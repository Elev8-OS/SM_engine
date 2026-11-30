# LinkedIn lane (Elev8 founder profile)

Data cards and post drafts for LinkedIn. The engine renders and prepares. Claude writes the text (through Make), a human approves
every draft in GHL. Nothing is published automatically.

## Flow

1. Make calls `POST /linkedin/plan` with a source. The answer holds the card definition, the facts and a ready prompt.
2. Make sends the prompt to Claude and gets the post text.
3. Make calls `POST /linkedin/draft` with the same source and the text. The engine renders the card (4:5 and 1:1), stores it
   and creates a LinkedIn draft in GHL. Make then mails the approval link.

All routes need the `x-api-key` header.

## Sources

| source | Data | Extra fields |
|---|---|---|
| `cancellations` | Stornoquote nach Kanal (Elev8 `get_cancellation_analysis`) | `year`, `month` (default: last full month) |
| `occupancy` | Auslastung (Elev8 `get_occupancy_rate`) | `year`, `month` |
| `leadtime` | Vorlaufzeit nach Kanal (Elev8 `get_booking_lead_time`) | `year`, `month` |
| `question` | "Frage der Woche", for example from Fireflies themes | `question`, `points[]` (1 to 4) |
| `case` | Vorher/Nachher of a customer | `customerLabel`, `metric`, `before {value,label}`, `after {value,label}`, `delta`, `caption` |

Or pass a ready `card` (types `bars`, `stat`, `question`, `compare`, see `src/card.js`).

Counts of cancellations are added up across currencies. Money is never added up. Channels with fewer than 10 bookings are left out,
channels under 30 bookings are marked "kleine Stichprobe".

## Privacy rules (enforced in code)

- Emails, phone numbers, IBANs and links in a card or text are refused (400).
- A customer name (`customer.name`) is refused unless `customer.referenceApproved` is `true`. Default is an anonymous label.
- The prompt tells Claude not to use names of customers, guests, staff, prospects or competitors and not to quote offer prices.
- Fireflies content must be reduced to anonymous themes in Make before it reaches the engine. The engine never reads Fireflies.

## GHL

`createPlatformDraft` uses the `linkedin` key of `GHL_ACCOUNT_IDS`. Connect LinkedIn in GHL first, then add its account id
(see `GET /ghl/accounts`). Without it the card is still rendered and returned, and the draft answer says `skipped`.
Images are stored in S3 (presigned link, 7 days). Without S3 no GHL draft is created.

## Test

`node test/linkedin.js` (renders every card type in both formats into `out/linkedin`).

## Steps card (card type `steps`)

A vertical timeline with 1 to 4 numbered steps (`steps: [{ title, text }]`, title up to 36 characters, text up to 110). Used for journeys and how-tos, rendered with `renderCard`. Several cards can be put into one PDF for a LinkedIn document post.

## Chat excerpt card (`source: "chat"`)

A short excerpt of a real conversation, shown as two or three chat bubbles. Used for guest questions (Hostbuddy) and customer questions.

- The caller rewrites the excerpt first (Make + Claude): invented first names, personal details removed, lightly shortened. The engine refuses names without a `*` at the end, emails, phone numbers, IBANs and links.
- Body fields: `source=chat`, `messages` (repeat the field; each value `guest::Mara*::text` or `host::Jonas*::text`, up to 4), `topic`, `points` (repeat, for the post text).
- The footer says "*Name geändert. Echter Gesprächsausschnitt, anonymisiert." The post text starts with the excerpt and repeats the footer line.
