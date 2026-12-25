# Comment automations, backend design

> **How this was made.** The general idea and the thinking are mine, done with pen and paper. Then I had AI agents (Claude and Gemini) work in parallel. They worked out and challenged the details, built and ran the simulation, and helped write this text, which made the whole thing much faster. The final calls are mine.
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
```text

╭──────────────────────╮              ╭────────────────────────────────╮                ╔══════════════════════╗
│ Instagram            │              │ Webhook ingress      «process» │                ║ Postgres             ║
│ «external»           │              │ check signature                │                ║ state and queues     ║
│                      │  webhooks    │ save events                    │  INSERT        ║                      ║
│ comments             │─────────────▶│ return 200 in under 5 s        │───────────────▶║  events              ║
│ messages             │              ╰────────────────────────────────╯                ║  queue: incoming     ║
│ our own DMs (echoes) │                                                                ║                      ║
│                      │                                                                ║                      ║
│                      │              ╭────────────────────────────────╮                ║                      ║
│                      │              │ Worker               «process» │                ║                      ║
│                      │              │ ╭────────────────────────────╮ │                ║                      ║
│                      │              │ │ Router                     │ │ short locked   ║  contacts            ║
│                      │              │ │ start or resume a run      │◀────────────────▶║  one lock per person ║
│                      │              │ ╰────────────────────────────╯ │ transactions   ║                      ║
│                      │              │ ╭────────────────────────────╮ │                ║                      ║
│                      │              │ │ Sweeper                    │ │                ║  runs                ║
│                      │              │ │ deadlines, uncertain sends │◀────────────────▶║  timer: wait_until   ║
│                      │              │ ╰────────────────────────────╯ │                ║                      ║
│                      │              │ ╭────────────────────────────╮ │                ║                      ║
│                      │              │ │ Sender                     │ │                ║  sends               ║
│                      │              │ │ recheck, pace, then send   │◀────────────────▶║  queue: outgoing     ║
│                      │              │ ╰────────────────────────────╯ │                ║                      ║
│                      │              │               │                │                ║                      ║
│                      │              │               │  after commit  │                ║  account_limits      ║
│                      │              │               ▼                │                ║  pace and pause      ║
│ private replies      │              │ ╭────────────────────────────╮ │                ║                      ║
│ DMs                  │  HTTPS       │ │ Platform adapter           │ │                ║                      ║
│ comment replies      │◀───────────────│ result: sent, rejected,    │ │                ║                      ║
│                      │              │ │ retry later or unknown     │ │                ║                      ║
│                      │              │ ╰────────────────────────────╯ │                ║                      ║
╰──────────────────────╯              ╰────────────────────────────────╯                ║                      ║
                                                                                        ║                      ║
                                                                                        ║  automations         ║
                                                                                        ║  on or off, priority ║
╭──────────────────────╮              ╭────────────────────────────────╮                ║                      ║
│ Customer     «actor» │              │ Automation API  «existing app» │  versions      ║  automation_versions ║
│ builds automations   │─────────────▶│ create, publish, disable       │───────────────▶║  never edited        ║
│ reads the run log    │              │ stop all, run log              │                ║                      ║
╰──────────────────────╯              ╰────────────────────────────────╯                ╚══════════════════════╝

Rule: no database lock is ever held while Instagram is being called.
```

The ingress only checks the signature, saves the event and returns 200. It runs separately, so a worker crash doesn't stop us receiving. That matters, since Meta [unsubscribes an app](https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks) after an hour of failed message webhooks.

The worker runs three loops. The router handles incoming events, the sender paces outgoing messages, and the sweeper takes care of deadlines and messages we're not sure about. We scale by running more copies. They pick up rows with `FOR UPDATE SKIP LOCKED`, so two never grab the same work.

I skipped Kafka and Temporal. With a separate queue, saving an event and queueing it are two writes, and a crash in between loses the event. Here it's one row. Temporal is good at waiting, sure, but it still can't tell us if a DM went out. The downside is that Postgres takes all the polling. It saved and routed 12,000 comments in about 12 seconds on a laptop, so I'd only change this if it really gets slow.

## Data model

<!-- chart:2-data-model -->
```text

╭────────────────────────────╮           ╭────────────────────────────╮           ╭────────────────────────────╮
│ automations                │           │ runs                 timer │           │ events               queue │
├────────────────────────────┤           ├────────────────────────────┤           ├────────────────────────────┤
│ PK id                      │           │ PK id                      │           │ PK id                      │
│ FK account_id              │         * │ FK automation_id           │           │    account_id              │
│    status                  │     ╭─────│ FK version_id              │ 0..1    1 │    platform_user_id        │
│ FK live_version_id         │     │     │ FK contact_id     nullable │───────────│    kind                    │
│    priority                │     │     │ FK trigger_event_id        │           │    platform_event_id       │
╰────────────────────────────╯     │     │    post_id                 │           │    payload   jsonb         │
               │ 1                 │     │    status                  │           │    occurred_at             │
               │                   │     │    step_index              │           │    next_attempt_at         │
               │                   │     │    context   jsonb         │ *         │    attempts                │
               │ *                 │     │    invalid_answers         │─────╮     │    processed_at            │
╭────────────────────────────╮     │     │    wait_until              │     │     │    outcome                 │
│ automation_versions        │     │     │    finish_reason           │     │     ├────────────────────────────┤
├────────────────────────────┤     │     ├────────────────────────────┤     │     │ unique account, kind,      │
│ PK id                      │ 1   │     │ unique trigger_event_id    │     │     │        platform_event_id   │
│ FK automation_id           │─────╯     │ unique contact_id if live  │     │     ╰────────────────────────────╯
│    version                 │           ╰────────────────────────────╯     │
│    trigger   jsonb         │                          │ 1                 │
│    steps     jsonb         │                          │                   │
├────────────────────────────┤                          │ *                 │
│ unique automation, version │           ╭────────────────────────────╮     │
╰────────────────────────────╯           │ sends                queue │     │     ╭────────────────────────────╮
                                         ├────────────────────────────┤     │     │ contacts              lock │
                                         │ PK id                      │     │     ├────────────────────────────┤
                                         │ FK run_id                  │     │ 0..1│ PK id                      │
                                         │    step_index              │     ╰─────│    account_id              │
                                         │    attempt                 │           │    platform_user_id        │
╭────────────────────────────╮           │    kind                    │           │    last_inbound_at         │
│ account_limits             │           │    payload   jsonb         │           │    opted_out_at            │
├────────────────────────────┤           │    status                  │           ├────────────────────────────┤
│ PK account_id              │           │    send_after              │           │ unique account,            │
│    next_private_reply_at   │           │    expires_at              │           │        platform_user_id    │
│    next_lookup_at          │           │    started_at              │           ╰────────────────────────────╯
│    paused_until            │           │    platform_message_id     │
│    paused_reason           │           │    error_code              │
╰────────────────────────────╯           ├────────────────────────────┤           account_id points at the
                                         │ unique run, step, attempt  │           product's existing accounts
live = active or waiting                 ╰────────────────────────────╯
nullable = some ad comments
           arrive without an ID
```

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
```text
RUN: one person going through one automation
                                                                             invalid answer: ask again
                                                                                ╭───────────────╮
                                                                                │               ▼
trigger   ╭────────────────────────────────────╮  question sent     ╭──────────────────────────────────────╮
          │                                    │───────────────────▶│                                      │
● ───────▶│               active               │                    │               waiting                │
          │                                    │◀───────────────────│                                      │
          ╰────────────────────────────────────╯  valid answer      ╰──────────────────────────────────────╯
              │               │             │                           │         │                   │
              │               │             │                           │         │                   │
              │               │             │ stop all, opted out       │         │                   │
              │               │             │                           │         │                   │
              │ send refused, │             ╰────────╮      ╭───────────╯         │ deadline, or      │
 last step    │ too late, or  │                      │      │                     │ 3 invalid         │ newer
 sent         │ unconfirmed   │                      │      │                     │ answers           │ trigger
              │               │                      │      │                     │                   │
              ▼               ▼                      ▼      ▼                     ▼                   ▼
╔════════════════╗     ╔════════════════╗      ╔════════════════╗     ╔════════════════╗      ╔════════════════╗
║   completed    ║     ║     failed     ║      ║   cancelled    ║     ║   unanswered   ║      ║   superseded   ║
╚════════════════╝     ╚════════════════╝      ╚════════════════╝     ╚════════════════╝      ╚════════════════╝


────────────────────────────────────────────────────────────────────────────────────────────────────────────────

SEND: one message going out

                         rate limited: surely not sent                         ID back  ╔════════════════╗
                   ╭─────────────────────────────────────╮                   ╭─────────▶║      sent      ║◀───╮
                   │                                     │                   │          ╚════════════════╝    │
                   ▼                            ╭────────────────╮           │                                │
          ╭────────────────╮ commit, then call  │                │───────────╯                                │
● ───────▶│     queued     │───────────────────▶│    sending     │                                            │
          ╰────────────────╯                    │                │───────────╮ refused  ╔════════════════╗    │
                   │                            ╰────────────────╯           ╰─────────▶║    rejected    ║    │
                   │                                     │                              ╚════════════════╝    │
                   │ no longer needed                    │                                                    │
                   │ or window closed                    │                                                    │
                   │                                     │                                  echo or lookup    │
                   │                                     │                                  finds the message │
                   ▼                                     │  crash, timeout or                                 │
          ╔════════════════╗                             │  unclear error               ╭────────────────╮    │
          ║   cancelled    ║                             ╰─────────────────────────────▶│    unknown     │────╯
          ╚════════════════╝                                                            ╰────────────────╯


Rule: unknown never goes back to queued. A resend is a new row, allowed once, for the link only.
```

<!-- chart:4-pricing-sequence -->
```text
   ╭───────────╮               ╭─────────╮              ╭──────────╮                               ╭────────╮
   │ Instagram │               │ Ingress │              │ Postgres │                               │ Worker │
   ╰───────────╯               ╰─────────╯              ╰──────────╯                               ╰────────╯
         ┆                          ┆                         ┆                                         ┆
── 1  Someone comments "pricing" ───────────────────────────────────────────────────────────────────────────────
         ┆                          ┆                         ┆                                         ┆
         ┆      comment webhook     ┆                         ┆                                         ┆
         ├─────────────────────────▶┆                         ┆                                         ┆
         ┆                          ┆        save event       ┆                                         ┆
         ┆          200 OK          ├────────────────────────▶┆                                         ┆
         ┆◀╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤                         ┆                                         ┆
         ┆                          ┆                         ┆                                         ┆
         ┆                          ┆                         ┆ lock contact: create run, queue first DM┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆                                         ┆
── 2  First DM, then the public reply ──────────────────────────────────────────────────────────────────────────
         ┆                          ┆                         ┆                                         ┆
         ┆                          ┆                         ┆  lock contact: recheck, mark it sending ┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆   private reply: "What's your email?"   ┆
         ┆◀─────────────────────────────────────────────────────────────────────────────────────────────┤
         ┆                          ┆                         ┆                 message ID              ┆
         ├╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌▶┆
         ┆                          ┆                         ┆ run = waiting 7 days, queue public reply┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆   comment reply: "Sent you a DM!"       ┆
         ┆◀─────────────────────────────────────────────────────────────────────────────────────────────┤
         ┆                          ┆                         ┆        mark the public reply sent       ┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆                                         ┆
── 3  Waiting: one database row, nothing running ───────────────────────────────────────────────────────────────
         ┆                          ┆                         ┆                                         ┆
── 4  The person answers ───────────────────────────────────────────────────────────────────────────────────────
         ┆                          ┆                         ┆                                         ┆
         ┆  "it's ana@example.com"  ┆                         ┆                                         ┆
         ├─────────────────────────▶┆                         ┆                                         ┆
         ┆                          ┆        save event       ┆                                         ┆
         ┆                          ├────────────────────────▶┆                                         ┆
         ┆                          ┆                         ┆   lock contact: save email, queue link  ┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆  lock contact: recheck, mark it sending ┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆             DM with the link            ┆
         ┆◀─────────────────────────────────────────────────────────────────────────────────────────────┤
         ┆                          ┆                         ┆                 message ID              ┆
         ├╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌▶┆
         ┆                          ┆                         ┆        mark sent, run = completed       ┆
         ┆                          ┆                         ┆◀────────────────────────────────────────┤
         ┆                          ┆                         ┆                                         ┆
         ┆                          ┆                         ┆                                         ┆
```

When a comment comes in, the router checks the keyword and whether this person already had this automation on this post. If two automations match, the one with higher priority runs. Then it creates the run and queues the first DM.

Once that DM is confirmed, the run waits. The public reply goes out on the side and doesn't hold anything up. When the person writes back, we find their waiting run and look for an email in the text. A good one gets saved and the link is queued. A bad one gets "could you try again?", 3 tries in total. After 7 days without an answer the run ends.

A run moves only when an event arrives, a send finishes or a deadline passes. Each move is one short transaction that locks that person, and we never hold the lock while calling Instagram. Locks are always taken in the same order, so workers can't block each other forever.

If someone triggers another automation while we wait, the new one replaces the old one. Otherwise a person who ignored one question would hear nothing from us for up to 7 days. Turning an automation off stops new runs, and current ones finish.

## When things go wrong

The hard case is a crash right after Instagram accepts a message, because then we don't know if it went out. So we mark it `unknown` and look for proof. Instagram reports our own messages back to us, and we can also look up the conversation.

If the lookup works and still finds nothing, it depends on the message. The first DM and the public reply are never sent again. The link is sent once more, because a double link is better than no link after someone gave us their email.

<!-- chart:5-failure-sequences -->
```text
A. THE WORKER CRASHES AFTER INSTAGRAM ACCEPTED THE LINK

   ╭───────────╮                                    ╭──────────╮                                  ╭────────╮
   │ Instagram │                                    │ Postgres │                                  │ Worker │
   ╰───────────╯                                    ╰──────────╯                                  ╰────────╯
         ┆                                                ┆                                            ┆
         ┆                                                ┆   lock contact: recheck, mark it sending   ┆
         ┆                                                ┆◀───────────────────────────────────────────┤
         ┆                                                ┆               DM with the link             ┆
         ┆◀────────────────────────────────────────────────────────────────────────────────────────────┤
         ┆                                                ┆                                            ┆
         ┆                                                ┆                                   ✗ crash, ID lost
         ┆                                                ┆                                            ┆
── usually: the echo settles it ────────────────────────────────────────────────────────────────────────────────
         ┆                                                ┆                                            ┆
         ┆      echo of our own DM, saved by ingress      ┆                                            ┆
         ├───────────────────────────────────────────────▶┆                                            ┆
         ┆                                                ┆      same contact and text: mark sent      ┆
         ┆                                                ┆◀───────────────────────────────────────────┤
         ┆                                                ┆                                            ┆
── otherwise: no echo after 2 minutes ──────────────────────────────────────────────────────────────────────────
         ┆                                                ┆                                            ┆
         ┆                                                ┆  mark it unknown, look up the conversation ┆
         ┆◀────────────────────────────────────────────────────────────────────────────────────────────┤
         ┆                                                ┆             if found: mark sent            ┆
         ┆                                                ┆◀───────────────────────────────────────────┤
         ┆                                                ┆      if no message: queue it once more     ┆
         ┆                                                ┆◀───────────────────────────────────────────┤
         ┆                                                ┆      if lookup failed: try again later     ┆
         ┆                                                ┆◀───────────────────────────────────────────┤
         ┆                                                ┆                                            ┆

════════════════════════════════════════════════════════════════════════════════════════════════════════════════

B. THE ANSWER ARRIVES JUST AS THE DEADLINE PASSES

         ╭────────╮                                 ╭──────────╮                                  ╭─────────╮
         │ Router │                                 │ Postgres │                                  │ Sweeper │
         ╰────────╯                                 ╰──────────╯                                  ╰─────────╯
              ┆                                           ┆                                            ┆
              ┆                lock contact               ┆                                            ┆
              ├──────────────────────────────────────────▶┆                                            ┆
              ┆                                           ┆          lock contact: has to wait         ┆
              ┆                                           ┆◀───────────────────────────────────────────┤
              ┆       save email, queue link, commit      ┆                                            ┆
              ├──────────────────────────────────────────▶┆                                            ┆
              ┆                                           ┆                lock granted                ┆
              ┆                                           ├╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌▶┆
              ┆                                           ┆    run is no longer waiting: do nothing    ┆
              ┆                                           ┆◀───────────────────────────────────────────┤
              ┆                                           ┆                                            ┆
```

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

Three cheap queries check this.

1. Every run gets a short code. `D+ P+ L+` means the DM, public reply and link all went out. If the code doesn't fit the run's status, something is wrong.
2. Every comment marked as started has one run, and every run has one comment.
3. The number and summed hash of our message IDs should match what Instagram reported back. If they don't, it's a reason to look, since a report can get lost too.

A comment we never received won't show up here. For that I'd compare Instagram's comment count.

## Testing

The core ran against a real Postgres with nine workers and a fake Instagram that drops responses, rewrites links and blocks accounts. The last run had 660 random scenarios, about 20,000 runs and 3,300 crashes. No deadlocks, nothing stuck, no first DM sent twice.

Earlier versions did break, which was the point. When Instagram blocked only the public replies, we paused the whole account and the typical first DM waited 49 minutes. So now a blocked public reply only delays itself, and that wait is about a minute.

One check still failed once. If a comment comes without the person's ID and we also lose the response to our DM, that DM can end up linked to the wrong run. It should be rare, so I left it.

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

So "prisin" should still get a DM. I remembered the Levenshtein algorithm from my uni lectures. It counts how many letters you have to change to turn one word into another. So that got tested first, and well, on its own it doesn't work great here. "prisin" is two letters away from "pricing", and if we allow two then "driving" matches as well.

So we compare how the words sound. A soft "c" turns into "s", and then only one letter is off.

<!-- chart:6-typos -->
```text
PEOPLE TYPE THE WAY THEY SPEAK

                                    ╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮
                           keyword  │ p ││ r ││ i ││ c ││ i ││ n ││ g │
                                    ╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯
╭──────────────╮                      =    =    =    ✗    =    =    ✗    2 letters off, too far
│ prisin pls!! │                    ╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮
╰──┬───────────╯           comment  │ p ││ r ││ i ││ s ││ i ││ n ││ · │
   o                                ╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯
  /|\
  / \                                                │
                                                     │  say it out loud, soft c sounds like s
                                                     ▼
                                    ╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮
                           keyword  │ p ││ r ││ i ││ s ││ i ││ n ││ g │
                                    ╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯
                                      =    =    =    =    =    =    ✗    1 letter off, close enough
                                    ╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮╭───╮               │
                           comment  │ p ││ r ││ i ││ s ││ i ││ n ││ · │               │
                                    ╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯╰───╯               ▼
                                                                           ╭──────────────────────╮
                                                                           │ ╲__              __╱ │
                                                                           │    ╲____________╱    │
                                                                           │       DM sent!       │
                                                                           ╰──────────────────────╯

────────────────────────────────────────────────────────────────────────────────────────────────────────────────

SOME WORDS ARE JUST DIFFERENT

╭────────╮                       ╭───────────────────────────────────╮       ╭─────────────────────────────────╮
│ price? │                       │ comments that didn't match        │       │ 14 people wrote "price"         │
╰──┬─────╯   ╭───────╮           │                                   │       │ and got nothing.                │
   o         │ PRICE │           │ price     ●●●●●●●●●●●●●● 14       │       │                                 │
  /|\        ╰──┬────╯  ───────▶ │ cost      ●●●●● 5                 │─────▶ │ ╭────────╮  ╭──────╮            │
  / \           o                │ how much  ●●● 3                   │       │ │ Add it │  │ Skip │            │
               /|\               │                                   │       │ ╰────────╯  ╰──────╯            │
               / \               ╰───────────────────────────────────╯       ╰─────────────────────────────────╯


Numbers are made up for the example.
```

An exact match always goes first, and the first letter has to be the same. Typos count only for keywords with 6 letters or more, because "info" is one letter away from "into". A wrong match would DM someone who didn't ask, and "praising" can still slip through, so the customer can turn this off.

No typo rule will catch "price", because, well, it's just another word. But we already log the comments that didn't match, so we can show the customer what people really type and let them add it in one click.

This was only tested on an English word list and isn't part of the simulation.

## Not sure about

Replacing a waiting run is a product decision, so I'd check it with real users.

The first DM limit is supposedly one per comment, but Meta's docs could also mean one per person. If it's per person, Instagram would refuse a first DM to someone we already messaged that way, and that run would just fail. So I'd test it before launch.
