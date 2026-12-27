# Comment automations, backend design

> **How this was made.** The general idea is mine, worked out with pen and paper. Then I had Claude and Gemini work on the details in parallel, which made the whole thing much faster. The final calls are mine. Who did what is at the end, in AI Usage Disclosure.
>
> I put real time and effort into this, so please take the time to read it from top to bottom. It's about a 10 minute read with the charts.

## The short version

It's one app and Postgres. Postgres holds the state and is also the queue, so we don't need a broker or a workflow engine.

An automation is a list of steps. One person going through it is a run. Waiting for their answer is just a database row with a deadline, so nothing has to stay running.

Two things are hard here. We wait for someone who may never answer, and we send messages we can't take back. So most of this design is about those two.

## What I assumed

| Topic | Assumption |
|---|---|
| Existing system | It already gives us comments and messages, and can send replies and DMs. |
| "pricing" | Matches as a whole word in any case, so "Pricing please!" works. Small typos count too. More on that in Fun stuff. |
| Repeat comments | Once per person per post. The customer can allow more. |

I changed one thing from the brief. It posts "Sent you a DM!" first and sends the DM after. I send the DM first, because if it fails the public reply is a lie. Swapping it back is easy, because it's just the order of two steps.

## Instagram's rules

These shape the design more than anything else.

| Rule | What it means for us |
|---|---|
| [One message](https://developers.facebook.com/documentation/instagram-platform/private-replies) to a commenter, within 7 days | The first DM has to ask for the email right away. |
| More messages [only after they answer, for 24 hours](https://developers.facebook.com/documentation/instagram-platform/private-replies) | No reminders, and every message needs an expiry time. |
| [750 first DMs an hour](https://developers.facebook.com/documentation/instagram-platform/overview) per account | The real bottleneck. 10,000 comments take over 13 hours. |
| Webhooks can [repeat](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup) and [arrive out of order](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks) | We remove duplicates and sort by Instagram's time. |

## Architecture

<!-- chart:1-components -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/1-components-dark.png">
  <img src="architecture/diagrams/images/1-components-light.png" alt="Component diagram. Instagram sends webhooks to the ingress process, which saves events in Postgres. The worker (router, sweeper, sender) reads and writes Postgres, and calls Instagram through the platform adapter after commit. Customers manage automations through the API.">
</picture>

The ingress only checks the signature, saves the event and returns 200. It runs separately, so a worker crash doesn't stop us receiving. That matters, since Meta [unsubscribes an app](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks) after an hour of failed message webhooks.

The worker runs three loops. The router handles incoming events, the sender paces outgoing messages, and the sweeper takes care of deadlines and messages we're not sure about. We scale by running more copies. They pick up rows with `FOR UPDATE SKIP LOCKED`, so two never grab the same work.

I skipped Kafka and Temporal. With a separate queue, saving an event and queueing it are two writes, and a crash in between loses the event. Here it's one row. Temporal is good at waiting, sure, but it still can't tell us if a DM went out. The downside is that Postgres takes all the polling. It saved and routed 12,000 comments in about 12 seconds on a laptop, so I'd only change this if it really gets slow.

## Data model

<!-- chart:2-data-model -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/2-data-model-dark.png">
  <img src="architecture/diagrams/images/2-data-model-light.png" alt="Data model with seven tables: automations, automation_versions, runs, sends, events, contacts and account_limits, with their columns, keys and unique rules.">
</picture>

Steps are stored as JSON in a version that never changes, so editing an automation doesn't touch people who are halfway through.

```json
[
  { "type": "private_reply", "text": "Happy to help! What's your email?" },
  { "type": "comment_reply", "text": "Sent you a DM!" },
  { "type": "wait_for_input", "expect": "email", "days": 7, "attempts": 3 },
  { "type": "send_dm", "text": "Here you go: https://example.com/pricing" }
]
```

Hard coding this one flow would mean new code for every small change, and a full graph builder is too much for now. A list of steps sits in the middle, and branching can wait.

Postgres enforces the main rules with unique indexes, so a bug in the code can't break them.

```sql
CREATE UNIQUE INDEX events_once ON events (account_id, kind, platform_event_id);
CREATE UNIQUE INDEX runs_one_per_trigger ON runs (trigger_event_id);
CREATE UNIQUE INDEX runs_one_live_per_contact ON runs (contact_id)
  WHERE status IN ('active', 'waiting');
CREATE UNIQUE INDEX sends_once ON sends (run_id, step_index, attempt);
```

## How a run works

<!-- chart:3-states -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/3-states-dark.png">
  <img src="architecture/diagrams/images/3-states-light.png" alt="State diagrams. A run moves between active and waiting, and ends as completed, failed, cancelled, unanswered or superseded. A send goes from queued to sending, then to sent, rejected or unknown, and can be cancelled while queued.">
</picture>

<!-- chart:4-pricing-sequence -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/4-pricing-sequence-dark.png">
  <img src="architecture/diagrams/images/4-pricing-sequence-light.png" alt="Sequence diagram of the pricing example. The comment is saved, the first DM asks for an email, the public reply goes out, the run waits, and the answer triggers the DM with the link.">
</picture>

When a comment comes in, the router checks the keyword and whether this person already had this automation on this post. If two automations match, the one with higher priority runs. Then it creates the run and queues the first DM.

Once that DM is confirmed, the run waits. The public reply goes out on the side and doesn't hold anything up. When the person writes back, we find their waiting run and look for an email in the text. A good one gets saved and the link is queued. A bad one gets "could you try again?", 3 tries in total. After 7 days without an answer the run ends.

A run moves only when an event arrives, a send finishes or a deadline passes. Each move is one short transaction that locks that person, and we never hold the lock while calling Instagram. Locks are always taken in the same order, so workers can't block each other forever.

If someone triggers another automation while we wait, the new one replaces the old one. Otherwise a person who ignored one question would hear nothing from us for up to 7 days. Turning an automation off stops new runs, and current ones finish.

## When things go wrong

The hard case is a crash right after Instagram accepts a message, because then we don't know if it went out. So we mark it `unknown` and look for proof. Instagram reports our own messages back to us, and we can also look up the conversation.

If the lookup works and still finds nothing, it depends on the message. The first DM and the public reply are never sent again. The link is sent once more, because a double link is better than no link after someone gave us their email.

<!-- chart:5-failure-sequences -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/5-failure-sequences-dark.png">
  <img src="architecture/diagrams/images/5-failure-sequences-light.png" alt="Sequence diagrams of two failures. In A the worker crashes after Instagram accepted the link, and the echo or a lookup settles it. In B the answer arrives as the deadline passes, and the contact lock decides who goes first.">
</picture>

| Case | What we do |
|---|---|
| Duplicate webhook | The unique index drops it. |
| Two answers at once | The lock makes them wait in line. |
| Answer comes before we're waiting | We keep it and use it when the wait starts. |
| Answer comes right at the deadline | Both need the same lock, and unread answers go first. |
| "Stop" right before a send | The sender checks for new messages first. |
| Rate limit | Nothing went out, so we queue it again and wait a bit. |
| Other temporary errors | We retry with longer and longer pauses, but only if we know nothing went out. |
| Token expired | The account pauses and the customer is told. |
| Too late to send | The run ends and the log says why. |

First DMs go out at most once every 5 seconds per account, and posts take turns. So one viral post doesn't block the others.

## Did we send everything?

At the beginning I was thinking of a checksum. Count everything we sent, hash the message IDs, and compare that with what Instagram reports back. It's cheap, and it even notices when the count is right but one message is wrong. But then, say it doesn't match. Well, now what? It tells me something is off, but not which message.

So I thought, why not keep a list and cross things off? It works like this. When a DM goes out, we save its ID, and Instagram reports the same ID back to us. If the two match, it's crossed off. Whatever is still open after 5 minutes gets checked, and we know exactly which DM it is.

<!-- chart:7-self-check -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/7-self-check-dark.png">
  <img src="architecture/diagrams/images/7-self-check-light.png" alt="Illustration of the cross off list. Instagram reports the DMs to Ana and Ben, so they are crossed off. The DM to Cleo is still open after 5 minutes, so we ask Instagram for that one message. If it is there, we cross it off. If not, a person checks and nothing is sent again. Below, a reported DM that is not on the list is either one we sent before a crash or one the owner typed by hand.">
</picture>

Usually only the report got lost, so we ask Instagram for that one message and cross it off. If Instagram doesn't have it, a person checks. We don't send it again on our own, because Instagram did tell us it went out.

The nice part is that it needs no new table. Both lists are already in Postgres, since we save those reports anyway, so it's one query. In my test Postgres built a temporary hash table for it by itself, and went through 24,000 DMs in about 20 ms.

The list can't see a message we forgot to queue, though. So two more small queries cover that.

1. Every run gets a short code. `D+ P+ L+` means the DM, public reply and link all went out. If the code doesn't fit the run's status, something is wrong.
2. Every comment marked as started has one run, and every run has one comment.

A comment we never received won't show up here. For that I'd compare Instagram's comment count.

## Testing

The core ran against a real Postgres with nine workers and a fake Instagram that drops responses, rewrites links and blocks accounts. The last run had 663 random scenarios, about 20,600 runs and 3,400 crashes. No deadlocks, nothing stuck, no first DM sent twice.

In that run 327 DMs disappeared on purpose, right after the fake Instagram said they went out. Exactly those 327 stayed on the list. I also tried the old checksum on the same kind of data, and it raised an alarm every time a report got lost or the owner typed a DM by hand. The list didn't.

Earlier versions did break, which was the point. When Instagram blocked only the public replies, we paused the whole account and the typical first DM waited 49 minutes. So now a blocked public reply only delays itself, and that wait is about a minute.

One rare problem is still there. If a comment comes without the person's ID and we also lose the response to our DM, that DM can end up linked to the wrong run. It's rare and didn't show up in the last run, so I left it.

Instagram was simulated from its docs, and I didn't test a crash of Postgres itself.

## What I left out

| Left out | When I'd add it |
|---|---|
| Branching and a visual builder | When customers need more than a list. |
| Pausing when the owner answers by hand | Soon, as an option. |
| Suggesting words people really type | Soon, since we already log what didn't match. |
| A faster way for viral posts | When queues get long. We could ask people to DM us first, which skips the 750 limit. |

## Fun stuff

From my experience in marketing, people type in a rush or just goof around, but someone who comments is already a warm lead, and it would be silly to lose them over one wrong letter.

So "prisin" should still get a DM. I remembered the Levenshtein algorithm from my uni lectures. It counts how many letters you have to change to turn one word into another. The catch is that "prisin" is two letters away from "pricing", and if we allow two, then "printing" matches as well.

But writing "s" instead of "c" isn't really a typo, people just write what they hear. So we first turn a soft "c" into "s", and only then count the letters with Levenshtein. Now "prisin" is just one letter off, so it gets the DM, and "printing" is still two, so it doesn't.

<!-- chart:6-typos -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="architecture/diagrams/images/6-typos-dark.png">
  <img src="architecture/diagrams/images/6-typos-light.png" alt="Illustration of typo matching. &quot;prisin&quot; is two letters off &quot;pricing&quot;, but only one once soft c is read as s, so the DM is sent. Below, comments that did not match are counted, and the customer can add &quot;price&quot; as a keyword.">
</picture>

An exact match always goes first, and the first letter has to be the same. Typos count only for keywords with 6 letters or more, because "info" is one letter away from "into". A wrong match would DM someone who didn't ask, and "praising" can still slip through, so the customer can turn this off.

No typo rule will catch "price", because, well, it's just another word. But we already log the comments that didn't match, so we can show the customer what people really type and let them add it in one click.

This was only tested on an English word list and isn't part of the simulation.

## Not sure about

Replacing a waiting run is a product decision, so I'd check it with real users.

The first DM limit is supposedly one per comment, but Meta's docs could also mean one per person. If it's per person, Instagram would refuse a first DM to someone we already messaged that way, and that run would just fail. So I'd test it before launch.

## AI Usage Disclosure

I worked out the general idea myself with pen and paper before using any AI. Checking that every message really went out was my idea, and so were using a checksum for it, handling typos in keywords and running simulations against the design. I also made the final decisions, such as sending the DM before the public reply and replacing the checksum with the list.

I used Claude to research Instagram's limits, work out the detailed architecture and data model together with Gemini, write and run the simulation, and draw the charts. Claude also wrote this text from my direction and feedback. When I suggested a hash table to find the exact missing message, Claude turned that into the list and tested it.

I used Gemini to work on the architecture with Claude, challenge its choices, and review the design, the list and this text.

I used Grok for an additional opinion on the design.
