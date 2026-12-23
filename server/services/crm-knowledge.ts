/** The Gibbs feature knowledge base — everything Gibbs knows about how the
 *  CRM works (as opposed to live data, which comes from lookup tools).
 *
 *  KEEPING THIS FRESH: whenever a feature ships, renames, or is removed,
 *  update this file — and run `npm run audit:gibbs` to catch drift (it
 *  cross-checks the sidebar nav and routes against this text). A page
 *  missing here means Gibbs will deny it exists.
 */

import { ONLINE_PAYMENTS_ENABLED, ONLINE_ACH_ENABLED, OFFICE_PHONE } from "@shared/online-payments";

// Staged go-live: cards are on, online bank transfer (ACH) is not yet.
const ONLINE_CARDS_ONLY_NOTICE = ONLINE_PAYMENTS_ENABLED && !ONLINE_ACH_ENABLED
  ? `
## CURRENT STATUS: ONLINE PAYMENTS ARE CARD ONLY (overrides every bank-transfer description below)
- Online card payments through Stripe are ON (3% card convenience fee applies).
- Online bank transfer (ACH) is temporarily NOT offered. Every online pay screen (invoice pay page, Customer Portal, quote deposits, e-sign deposits, Field app) offers the card option only.
- A customer who wants to avoid the card fee can pay by check or cash, or call ${OFFICE_PHONE}. Do NOT tell anyone to pay by bank transfer online while this notice is here, and do not guess when it will return.
`
  : "";

// Injected at the top of the KB only while the kill switch in
// shared/online-payments.ts is off — disappears by itself on re-enable.
const ONLINE_PAYMENTS_OFF_NOTICE = ONLINE_PAYMENTS_ENABLED
  ? ""
  : `
## CURRENT STATUS: ONLINE (STRIPE) PAYMENTS ARE TURNED OFF (overrides every payment description below)
- All online card and bank-transfer (ACH) payments through Stripe are temporarily DISABLED company-wide.
- Customers CANNOT pay online right now: the invoice pay page, the Customer Portal "Pay Now" button, quote deposit payment, and e-sign document deposits all show an "online payments are temporarily unavailable — call ${OFFICE_PHONE}" notice instead of a pay button. Payment links that were already sent no longer work.
- Staff CANNOT generate payment links or use "Take Card Payment" in the Field app, and the "Payment Link" button is hidden in the CRM.
- What still works: invoices and quotes can still be sent and viewed; payments by cash or check are recorded manually ("Record Cash/Check" / Record Payment on the invoice); financing applications still work.
- Quotes that need a deposit (Custom Install, Proposal, Custom Service) and e-sign documents with a deposit cannot be completed online by the customer until payments are back — the customer should call the office.
- NEVER tell anyone to pay online, send a payment link, or take a card payment while this notice is here. Do not guess when payments will return.
`;

export const CRM_FUNCTIONALITY_KNOWLEDGE = `
# GHVAC CRM System - Complete Feature Guide
${ONLINE_PAYMENTS_OFF_NOTICE}${ONLINE_CARDS_ONLY_NOTICE}
## INVOICES

### Invoice Types
- **Standard Invoice**: Regular invoice for completed work
- **Maintenance Invoice**: Auto-generated for maintenance agreement renewals

### Invoice Statuses
- **Draft**: Invoice is being prepared, not visible to customer
- **Sent**: Invoice has been emailed/texted to customer, awaiting payment
- **Viewed**: Customer has opened/viewed the invoice but not yet paid
- **Paid**: Payment has been received and recorded in full
- **Partial**: Partial payment has been received, balance still due (normal for a progress invoice between stages)
- **Void**: Invoice cancelled, no longer valid

### Auto Pay / Auto Invoice
When creating or editing an invoice, the "Auto Pay" or "Auto Invoice" option means:
- The system will automatically generate and send renewal invoices for maintenance agreements
- For maintenance agreements with "auto_invoice" billing preference, the system checks daily for agreements due for renewal
- When nextInvoiceDate is reached, a new invoice is automatically created and emailed to the customer
- This eliminates manual invoice creation for recurring maintenance customers

### Invoice Payment Methods
- **Stripe**: Customer pays by card or bank transfer (ACH) on the invoice's own page, through a single-use secure checkout (see "One payment only" below)
- **Manual Payment**: Record check, cash, or other payment methods
- **Financing**: Customer applied for financing (GreenSky or other provider)

### Invoice Portal
- Customers receive a unique link to view and pay their invoice online
- Portal shows invoice details, line items, and total
- Pay buttons open a single-use Stripe checkout; the page then shows Paid, or Bank transfer processing, and the buttons disappear
- Portal tracks when customer views the invoice

---

## MAINTENANCE AGREEMENTS

### Agreement Statuses
- **Pending**: New agreement awaiting first payment. No visits scheduled yet.
- **Active**: Agreement is fully operational. Customer has paid, visits are scheduled.
- **Grace Period**: Renewal invoice was sent, customer has 30 days to pay before expiration.
- **Expired**: Grace period passed without payment. Agreement is no longer active.
- **Cancelled**: Agreement was manually cancelled.

### Billing Preferences (IMPORTANT: Choose when creating agreement)
When creating a new maintenance agreement, you must choose a billing preference:

- **Auto Invoice (autopay)**: 
  * System automatically generates and sends renewal invoices when due
  * Customer receives invoice via email with payment link
  * Payment is collected remotely via Stripe
  * Best for: Customers who prefer to pay online without technician involvement
  * Renewal invoices are sent automatically based on nextInvoiceDate
  
- **Pay on Visit**: 
  * NO automatic invoicing - technician collects payment in person
  * Payment is collected during the actual maintenance visit
  * Best for: Customers who prefer to pay cash/check on-site
  * No emails or automatic billing sent to customer

### Which Billing Preference Should I Choose?
- Choose **Auto Invoice** if the customer wants hands-off automatic billing and will pay by credit card online
- Choose **Pay on Visit** if the customer prefers to pay cash, check, or in-person during the maintenance appointment

### Agreement Lifecycle
1. Agreement created → Status: "Pending", isInitialCycle: true
2. Admin clicks "Send First Invoice" → Invoice sent to customer
3. Customer pays first invoice → Status changes to "Active", activationDate recorded, isInitialCycle: false
4. When nextInvoiceDate arrives (for auto_invoice only):
   - System generates renewal invoice automatically
   - Status changes to "Grace Period" (30-day window)
5. Customer pays renewal → New maintenance visits scheduled for next cycle
6. If 30 days pass without payment → Status: "Expired"

### Visits
- Maintenance visits are scheduled based on agreement frequency
- Visits have statuses: Scheduled, Completed, Cancelled
- Technicians see visits on their mobile app agenda
- When a visit is completed, it's marked done and logged

### Important Notes
- "Send First Invoice" button only appears for pending agreements with isInitialCycle=true
- Renewal processing only runs for active, non-initial, auto_invoice agreements
- Admin can manually trigger "Process Renewals" from the Agreements page

---

## WORK ORDERS

### Work Order Statuses
- **New**: Newly created, not yet scheduled
- **Scheduled**: Appointment is booked, waiting for dispatch
- **Dispatched**: Assigned to a technician
- **En Route**: Technician is traveling to the job site (auto-SMS sent to customer)
- **On Site**: Technician has arrived (auto-SMS sent to customer)
- **Completed**: Work is finished
- **Invoiced**: Work order has been invoiced
- **Paid**: Invoice for work order has been paid
- **Cancelled**: Work order was cancelled

### Work Order Types (Visit Types)
- **Service**: Repair, diagnostic, troubleshooting visit
- **Install**: Equipment installation (includes crawlspace encapsulation as a subtype)
- **Maintenance**: Scheduled tune-up or preventive maintenance
- **Sales**: Sales-related visit or consultation

### Work Order Subtypes
- Configurable via Settings > Work Order Subtypes
- Allows further categorization within each work order type (e.g., "Diagnostic", "Repair", "Tune-Up" under Service)
- Subtypes help with reporting and filtering

### Service Call Checklists
- Dynamic questionnaires based on service type
- Technicians complete checklists during the visit
- AI summarizes checklist responses for customer records
- Required questions must be answered before completing
- Checklists are configured in Settings > Service Checklists

### Linking to Projects
- Work orders can be standalone or linked to a project
- Project-linked work orders contribute to project progress
- Multiple work orders can belong to one project

---

## PROJECTS

### Project Statuses (Pipeline)
- **New (Lead)**: Initial inquiry, qualifying the opportunity
- **Proposal Sent**: Quote/proposal delivered to customer
- **Equipment Ordered**: Equipment has been ordered for the project
- **Equipment Arrived**: Equipment received, ready for installation
- **In Progress**: Active work underway
- **Completed**: All work finished
- **Closed**: Finalized, invoiced, and archived
- **Cancelled**: Project was cancelled

### Project Status Flow
Projects follow this simplified flow: New → Equipment Ordered → Equipment Arrived → In Progress → Completed → Closed

### Project Scheduling
- Projects REQUIRE start and end dates when created
- Displayed on the calendar view as continuous colored bars
- All projects appear on the Calendar tab by date range

### Project Value
- **Expected Value**: Populated when a quote is accepted
- **Actual Value**: Sum of paid invoices linked to the project

### Project Timeline
- Shows all activity chronologically
- Notes, photos, files, status changes
- Financial updates and milestones

---

## QUOTES

### Quote Statuses
- **Draft**: Being prepared, not sent to customer
- **Sent**: Delivered to customer via email
- **Accepted**: Customer approved the quote
- **Declined**: Customer rejected the quote
- **Expired**: Quote validity period passed
- **Converted**: Quote has been converted into an invoice or project

### Quote Types
- **Custom Install**: High-value installation proposals ($5k+); takes an online deposit (see Online payment & deposits)
- **Service Quote** (quick quote): Repair proposals — NO online payment/deposit; collected by invoice or in person
- **Proposal**: Formal project proposals; takes an online deposit
- **Custom Service**: Non-standard service work; takes an online deposit

### Internal costs vs customer line items
- A quote's line items are split: CUSTOMER line items (what the customer sees) and INTERNAL COSTS (labor, warranty reserve, worksheet cost build-up) shown in a separate amber "Internal costs" card on the quote detail page
- For Custom Pricing quotes the Internal costs card is ONE integrated breakdown (no separate items table — the cost lines ARE the build-up, so nothing is listed twice): grouped cost build-up (Materials & equipment lines, Labor with a payroll/benefits split, warranty reserve — each line keeps its show-to-customer/delete actions) → direct cost → sell price → WHERE THE PRICE GOES with a color-segmented share bar (direct cost + overhead / financing / commission / profit) → gross profit + margin %, crew days + GP per crew day, install type, and discount math when given. EVERY figure shows its percentage of the sell price beside the dollars. Service-mode quotes show their equivalent build-up (parts, shrinkage, labor, sales tax, warranty reserve, GHVAC warranty coverage). Older quotes without a stored snapshot fall back to the plain items table with a sell − costs margin readout
- RE-EDITING A CUSTOM QUOTE: the Internal costs card has an "Edit in Custom Pricing" button that re-opens the finalized quote in the worksheet (/crm/quotes/install-worksheet/<quoteId>) with every input, line, and calculated total restored — works on draft AND sent quotes, any time until the customer accepts (accepted/converted quotes are locked). Saving regenerates the quote's line items, totals, and costing snapshot in place; the customer/salesperson never get re-asked. Very old service quotes created before the worksheet stored its raw state can't be re-opened (the button hides)
- Internal costs NEVER appear on customer-facing surfaces: the public quote link, quote emails, the PDF, or presentation mode. A custom (worksheet) quote shows the customer one line — the package at its sell price
- In presentation mode the presenter can deliberately reveal the Internal costs panel with the "Internal costs" toggle button (top-right, next to Exit); it always resets to hidden
- Lines can be MOVED between sections after creation: in the Internal costs card each row has a "Show to customer" (eye) action that promotes it into the customer-facing list; customer rows have a "Move to internal costs" (eye-off) action. On custom quotes the sell price never changes when lines move — it stays the worksheet's price

### Menu quotes (optional add-ons — pick, sign & pay in person)
- Any customer-visible line item can be flagged as an OPTIONAL ADD-ON with the "Optional add-on — customer picks" chip in the mobile quote line-items editor
- Presenting a quote that has optional lines (mobile quote detail → Present to Client) turns the presentation into a menu: required lines show under "Included", optional lines are tap-to-add cards, and the total recalculates live as the customer picks
- The customer picks, signs, and enters their name right on the technician's phone; accepting records the chosen items + signature on the quote, marks it Converted, and instantly creates a sent invoice for exactly the accepted items — the app lands on that invoice to collect payment on the spot
- Declined optional items stay on the quote, so you can see what was offered vs. what was taken
- How it reflects in the CRM: the quote flips to Converted (line editing locks, PDF gets the APPROVED stamp, signer recorded), and on the quote detail (desktop AND mobile) every optional line carries a badge — "Optional add-on — customer picks" before the decision, then "Add-on — taken" (green) or "Add-on — declined" (grayed/dimmed) after
- The quote's stored total is rewritten to the ACCEPTED total on acceptance, so quote lists, dashboards, and sold analytics count what the customer actually took — before acceptance the quote counts in pipeline at the full menu value (max potential, same convention as options quotes counting their highest option)
- The auto-created invoice contains only the accepted customer-visible items, notes it was accepted in person, and links to the customer/property/work order; the work order's billing disposition flips to "invoice created"
- Deposit quote types (custom install / proposal / custom service) and options-mode quotes keep their existing flows — the menu applies to non-deposit quotes (built for lower-ticket service work / quick quotes)

### Multi-option quote totals (goals/analytics)
- An options-mode quote counts toward quoted pipeline at its HIGHEST-priced option (plus shared items); once accepted/sold it counts at the option the customer actually chose plus shared items — never the sum of all options
- Discounts on an options-mode quote apply PER OPTION: adding a discount (promotional $/%, the 15% maintenance discount, or a protection bundle's parts discount) creates one discount line per targeted option, each tagged to its option and sized from that option's own price (its lines + shared lines) — never computed from the combined total of all options. A percentage discount uses the same rate on every targeted option, so each option shows a different dollar amount off
- The Discounts dialog (quote detail → line items → "Discounts" button) manages everything in one place: it LISTS the discounts already on the quote (each removable with an ✕ right in the dialog), and below that adds a new one — pick Promotion (custom $ or %) or Maintenance (fixed 15%). On an options quote the targets are tappable option TILES (all selected by default); each selected tile live-previews exactly what comes off that option's own price as you type. The dialog stays open after applying so discounts stack in one sitting (e.g. 20% off Best, then $500 flat off Good, then another 5% everywhere). Rules: PROMOTION discounts stack — any number per option; maintenance and a protection bundle's parts discount are one per option Each option card shows its struck-through original price, its own discount lines, and "You save $X"; the quote detail's line-items section lists every discount by name per option (subtotal → each discount → option total), and an untagged discount line is badged "All options"

### Quote PDF
- Custom and quick quotes print with the same professional template as invoices: brand header, thick maroon rule, PREPARED FOR block, bordered items table, totals with Total in brand color. Internal costs never print

### Quote Acceptance Flow
1. Quote is created and sent to customer
2. Customer reviews via email link
3. Customer clicks Accept/Decline
4. If accepted:
   - Quote status → "Accepted"
   - If linked to project, project expectedValue is updated
   - For multi-option quotes the stored total switches to the selected option
   - Optional: Auto-create work order or invoice

### Financing Display
- Install quotes show dual payment options:
  1. Pay deposit via Stripe
  2. Apply for financing (GreenSky link)
- Financing link is configurable in CRM Settings > Payment Settings
- QUOTE APPROVAL ALERTS (CRM Settings → Payments → "Quote Approval Alerts"): an internal email goes to a configurable recipient list the moment ANY quote is approved — accepted in the CRM/presentation mode, signed by the customer on the public quote page, a paid deposit auto-accepting it, or an in-person menu-quote acceptance. Default recipients (until the list is saved) are every active owner and admin with an email; admins can set a custom list (add/remove chips, max 20), save an EMPTY list to turn alerts off, or Reset to Default. The email names the customer, quote number/title, selected option, total, deposit paid, and how it was approved, with an Open-the-quote button

### Online payment & deposits (HOW IT ACTUALLY WORKS — be precise)
- Online payment through the live quote page exists for THREE quote types
  only: Custom Install, Proposal, and Custom Service. Quick/service quotes
  have NO online payment — those are collected by invoice or in person.
- The online flow is sign-then-pay: the customer signs on the quote page
  (name + signature) FIRST, then goes to a secure single-use Stripe
  checkout for the DEPOSIT — never the full total up front.
- THE CHOICE IS HELD AFTER SIGNING: once the customer signs and clicks
  through to the deposit checkout, their quote page shows ONLY the option
  they signed for ("You chose Option B and signed on <date>") with one
  button to continue to payment. The other options, the signature pad and
  the name box are gone, on every device and in old tabs, and GHQ refuses a
  checkout for any other option. So a customer cannot go Back and pick
  something else, and there is never a second open checkout.
- ONLY THE OFFICE CAN UNDO THAT (owner, admin, supervisor or sales; not
  techs): open the quote in the CRM. An amber notice reads "Signed, waiting
  on the deposit" with who signed and when. Click "Reset customer's
  selection" and confirm. GHQ closes the open checkout, removes the
  signature, and the customer can choose and sign again from the same quote
  link. Nothing is charged or refunded, and the reset is recorded in the
  quote's activity. It cannot be reset once the deposit is paid or the quote
  is accepted.
- The deposit box on the quote page lists the deposit, the online
  convenience fee on that deposit, and the total due now (for example 50%
  deposit $1,500.00 + 3% card fee $45.00 = $1,545.00 due now).
- QUOTE PAGE CONTACT: the bottom of the customer's quote page shows the
  salesperson to ask: "Questions? Ask <name>: <their email>" plus the office
  phone. It uses the quote's "Assigned To" person; if nobody is assigned,
  whoever created the quote; if neither has an email, quotes@ghvac.work.
- The deposit percentage is a COMPANY SETTING, not a fixed rule: CRM →
  Settings → Payments → "Default Deposit Percentage". 50% is only the
  default when nothing has been saved there. NEVER say "all quotes require
  a 50% deposit" — the accurate answer is "deposits apply to the three
  payable quote types at whatever percentage Settings → Payments is set to
  (currently defaulting to 50%)."
- On a multi-option quote the deposit is calculated from the option the
  customer selected (plus shared items), never the sum of all options.
- PROPOSAL (Proposal Builder) quotes: accepting the quote creates ONE
  invoice for the whole job with a payment schedule, plus a project (see
  "Progress invoices" below). The deposit is that invoice's first stage;
  there is NO separate deposit invoice for these.
- CUSTOM INSTALL and CUSTOM SERVICE quotes keep the older flow: the deposit
  makes its own paid deposit invoice (DEP-...), and the remaining balance
  is billed on a second invoice afterwards, which collects its FULL
  balance due.
- An ordinary invoice (anything that is not a progress invoice) always
  collects its full balance due online; it has no stages.
- CREATING AN INVOICE FROM AN ACCEPTED QUOTE (Custom Install, Custom
  Service, quick quotes): the invoice must be tied to a work order. "Create
  Invoice" opens "Link to Work Order": a scrolling list of the customer's
  work orders, newest first, with a search box (number, title, type, date or
  status) when there are many. Pick one and click "Create Invoice", or click
  "Create New Work Order". The buttons always stay in view however many
  work orders the customer has.
- A quote accepted verbally or in person takes no deposit through the
  system — deposits belong to the online Stripe flow.
- E-signature documents are their own thing: each e-sign document can
  request its own deposit — a percent of the total OR an exact dollar
  amount — chosen when the document is built. Independent of the quote
  deposit setting.

### Progress invoices: one invoice per job, paid in stages (Proposal Builder quotes)
- WHEN IT IS CREATED: the moment a Proposal Builder quote is accepted, by
  ANY route (customer signs and pays the deposit online, the office clicks
  Accept, or the customer signs in person), GHQ creates:
  1. A PROJECT for the job (type Install, status "Equipment ordered"). An
     existing project is reused, never doubled, when: the quote already
     belongs to a project; its work order does; an Install Planner block for
     the quote has one; or the customer has exactly ONE open project with no
     invoice on it yet (for example a project the office made by hand before
     the quote was accepted). A project that was still a lead moves to
     "Equipment ordered". If the customer has two or more open projects GHQ
     does not guess: it makes a new one.
  2. ONE INVOICE for the full job price, linked to the project and the
     quote. It shows on the project's Invoices tab. The quote page's button
     reads "Open Invoice" instead of "Create Invoice".
- WRONG PROJECT? On the invoice's Payment schedule card click "Change
  project", pick another of that customer's projects and click "Move
  invoice". The invoice, its quote and any Install Planner block move
  together. Marking the job "Sold" in the Install Planner onto a project
  moves the invoice there too. An invoice can only go on a project that
  belongs to the same customer.
- ON THE PROJECT PAGE: the Overview tab has a "Job billing" card showing
  Paid, Due now and Still to collect, every stage with its status, and what
  happens next ("Waiting on the customer: $800.00 is due", or "Next to
  request: ..."), with an "Open invoice" button. It is read-only; stages are
  requested and changed on the invoice. The Invoices tab shows a line such
  as "Paid in stages: 2 of 4 paid. $800.00 due now", and clicking the row
  opens the invoice.
- THE PAYMENT SCHEDULE: open the invoice in the CRM; the "Payment schedule"
  card is at the top. It starts with two stages: "Deposit (X%)" (X = the
  company deposit setting, due right away) and "Remaining balance" (not
  due). There is no built-in schedule beyond that; the office plans the
  rest per job.
  The top of the card shows three figures: Paid, Due now, Still to collect.
  - "Add stage": name it and enter EITHER a dollar amount OR a percent of
    the job price (typing one fills in the other). The new stage comes out
    of the last stage, so the stages always add up to the job price.
  - Each stage row has one main button ("Request payment", or "Send to
    customer" once it is due) and a "..." menu with Edit stage, Undo request
    and Remove stage (a removed stage's amount goes back to the last stage).
    The LAST stage is always "whatever is left": it can be renamed but its
    amount cannot be typed. A PAID stage cannot be changed or removed.
  - THE REQUIRED DEPOSIT IS FIXED (it has a lock icon and no "..." menu): it
    cannot be renamed, changed, removed or un-requested, whether or not it
    has been paid. It is what the customer agreed to when they signed. To
    change it the quote itself has to change.
- REQUESTING A STAGE (done by hand, by the office): click "Request
  payment" on the stage and confirm. That makes it "Due now" on the
  customer's invoice page, then the Send Invoice window opens so the
  office can email or text it. NOTHING is sent automatically, and stages
  do NOT become due on their own when the project moves. "Undo request"
  takes it back. Stages are collected in order: requesting a later stage
  also makes every earlier unpaid stage due.
- WHAT THE CUSTOMER SEES AND PAYS: the invoice page (/i/...) looks like the
  quote page (same squared maroon style). The payment box is at the top: it
  lists what is due now, the card convenience fee and the total by card
  (for example "Startup and walkthrough $800.00, Card convenience fee (3%)
  +$24.00, Total by card $824.00"), then the Pay button, then the payment
  schedule: a progress bar ("$X paid of the $Y job price") and every stage
  marked Paid, Due now, or Not due yet. The invoice itself is below. The
  Pay button charges ONLY what is due now, never the whole balance. If
  nothing has been requested the page
  says "Nothing is due right now" and has no Pay button. After a stage is
  paid it says "Payment received. Thank you!" with the receipt. On the
  QUOTE page, before signing, the customer sees only the required deposit,
  not the full schedule.
- CHECKS AND CASH: "Record Payment" on a progress invoice asks for the
  AMOUNT RECEIVED (it pre-fills what is due now). Money fills the stages
  in order whatever way it was paid, so a deposit check marks the deposit
  stage paid. An amount larger than what the job still owes is refused.
- CARD FEE: the 3% card fee is added ON TOP of EVERY stage paid by card
  (the deposit, every middle stage and the final one) and goes on the
  invoice as its own line each time. GHQ never absorbs it and it never
  comes out of the job price: a $2,000 stage paid by card is a $2,060
  charge, and the job still gets its full $2,000. The schedule and the
  "% paid" are based on the job price only. The customer sees the fee
  before paying (invoice page and invoice email), and the office sees it
  in the "Request payment" confirmation. Cash and checks have no fee.
- EMAILS AND TEXTS: the invoice email has the same look as the quote email.
  On a progress invoice it shows "Due now" (the requested amount) and
  "Remaining on this job", not the whole balance as due. Its button reads
  "Pay now" with the amount, with a line saying what a card will be charged
  including the 3% fee. When nothing is due the button reads "View your
  invoice".
- ALL the double-payment safeguards below apply to every stage: one open
  checkout per invoice, single-use checkouts, and automatic refund of a
  payment that turns out not to be owed.
- QuickBooks receives ONE invoice for the job; each payment posts against it.
- Only Proposal Builder quotes do this. Quotes accepted BEFORE this
  feature that already had a paid deposit invoice stay on the old
  two-invoice flow.

### One payment only: the double-payment safeguards (HOW IT ACTUALLY WORKS)
- Every online payment (invoice, quote deposit, e-sign deposit) goes through
  a SINGLE-USE secure checkout: it can be completed once and expires after
  about 30 minutes. GHQ no longer hands out reusable Stripe payment links,
  and old links are shut off.
- Only ONE checkout can be open per invoice or deposit. If the customer
  comes back, the Pay button reopens that same checkout. GHQ asks Stripe
  before issuing another one, and refuses if it cannot get an answer.
- The customer's page always says where things stand, in plain words:
  "Confirming your payment…", "Paid. Thank you!" (amount, date, card last 4
  and a confirmation code that starts with GH-), "Bank transfer received.
  It clears in 3 to 5 business days. You do not need to pay again.", or
  "Your last payment did not go through. No money was collected." Pay
  buttons are gone once something is paid or a bank transfer is clearing,
  on every device. A toast announces each change.
- Bank transfer (ACH) takes 3 to 5 business days to clear. While it is
  clearing the invoice or deposit shows "Bank transfer processing" and
  paying again by card is blocked. If the transfer fails, the customer is
  emailed and the Pay buttons come back.
- E-sign document deposits are CARD ONLY (no bank transfer) and carry no
  fee, because the document can only be finished once the deposit is paid.
- "Payment Link" button (CRM invoice detail and quote detail): gives the
  link to GHQ's own customer page for that invoice or quote, with Copy,
  Open and Send via Text. It is safe to send more than once. If the item is
  already paid or a bank transfer is clearing, the button says so and gives
  no link.
- Field app: "Take Card Payment" on a job opens the single-use checkout.
  On the mobile invoice screen it shows a QR code for GHQ's invoice page:
  the customer scans it and pays on their own phone ("Pay on this phone"
  and "Text payment link to customer" are also there). The screen changes
  to Paid, or to Bank transfer received, by itself.
- CRM invoice detail → Financial Summary has an "Online payment" box: a
  status chip (Checkout open / Confirming payment / Bank transfer
  processing / Paid online / Online payment failed), a "Check now" button
  while something is in flight, and the list of every online attempt with
  amount, method and confirmation code.
- Quote detail: the "Check Deposit" button asks the processor right now
  whether the deposit was paid (it also finds a payment made through an old
  link). A chip shows a deposit that is in flight.
- Recording cash or a check (Record Payment) on an invoice: GHQ first
  closes any checkout the customer still has open. If the invoice was just
  paid online, nothing is recorded and the screen says so. If a bank
  transfer is clearing, GHQ asks before recording ("Record anyway" /
  "Don't record"); if staff record anyway, the bank transfer is refunded
  automatically when it clears.
- Safety net for payments GHQ cannot block (a check AND an online payment
  for the same invoice, a charge made directly in Stripe): the online
  payment is refunded automatically, the customer gets an email, and
  owners and admins get an alert. Stripe keeps its processing fee on a
  refund. Finds that are older than two weeks, or that came through an old
  link, are flagged for office review, not refunded automatically.
- Alerts: owners and admins get a bell notification when an online payment
  is received or a bank transfer starts, and a bell notification plus an
  email when a payment fails, a duplicate is refunded, something needs
  review, or a refund could not be issued. Clicking the alert opens the
  invoice, quote or document.
- Customers get an email when their payment is received, when a bank
  transfer starts, if it fails, and when a refund is issued.
- Invoices with a balance under $0.50 cannot be paid online.

### Card convenience fee (COMPANY POLICY)
- Credit card payments carry a 3% convenience fee ON THE AMOUNT CHARGED to
  the card (e.g. with the deposit set at 50%, a $10,000 quote takes a
  $5,000 deposit; by card that's $5,000 + 3% = $5,150). Bank transfer
  (ACH), cash, and check have NO fee — steer customers to bank transfer
  when they ask how to avoid the fee.
- Online payments (invoice pay page + quote deposits) offer both methods,
  disclose the fee up front, and automatically add the fee as its own line
  item on the invoice so totals match the Stripe charge exactly. For
  phone/in-person card payments, staff add the catalog item "Card payment
  convenience fee (3%)" manually.
- The full current policy lives in the Documents app → Gibbs folder →
  "Payments & fees policy" — read it with company_docs before answering
  detailed fee questions (that document wins if it differs from this note)

---

## CUSTOMERS

### Customer Types
- **Residential**: Single-family homes, condos, apartments
- **Commercial**: Businesses, offices, retail spaces
- **Property Manager**: Manages multiple properties

### Properties
- Customers can have multiple service properties
- Each property has its own address and property type
- Property type (residential/commercial) affects QuickBooks class assignment

### Customer Portal
- Self-service portal for customers at {domain}/portal — styled like the mobile app (bottom tab bar: Home, Quotes, Invoices, History, Profile)
- Home shows a greeting, open-invoice/pending-quote/agreement stats, upcoming appointments, and a "Need service?" request form; Maintenance Agreements and Environment Monitoring (sensors) live under "More"
- Customers log in with phone number or email + password; first-time signup verifies their phone by SMS code; forgot-password also works by SMS code (legacy magic links still validate)
- Customers can self-manage name/email/phone/password from the Profile tab; address changes are requested and reviewed by the office

---

## TAGGED COMMENTS & PAGE NOTES

### What are Tagged Comments?
Tagged comments (also called "page notes") let any CRM user leave context-specific notes or comments on ANY page in the CRM. Think of them like sticky notes attached to a specific page.

### How to Use
- Look for the **comment icon** (speech bubble) in the bottom-right corner of any CRM page
- Click it to open the comments panel for that specific page
- Type a note and optionally **tag/mention** another user by selecting them
- Tagged users receive a **notification** alerting them to the comment

### Key Features
- Comments are page-specific — a comment on the Invoices page stays on that page
- Tagged users see the comment in their **Notifications** panel
- Comments can be **resolved** (marked as handled) or **dismissed**
- Great for team collaboration: "Hey @John, check this customer's agreement" or "Reminder: follow up on this quote"

### Where to Find Tagged Comments
- The **Notifications** page (/crm/notifications) shows all comments where you were tagged
- Each page shows its own comments when you open the comments panel

---

## LEAD FUNNEL (PROSPECT MANAGEMENT)

### What is the Lead Funnel?
The Lead Funnel (sidebar: "Lead Funnel", URL: /crm/prospect-funnel) is a Kanban-style sales pipeline for managing prospects and leads through the sales process.

### Lead Classification
Leads are classified on two dimensions:
- **Lead Temperature**: Hot, Warm, Cold — indicates urgency/likelihood of closing
- **Customer Driver**: What motivated the customer (e.g., equipment failure, upgrade, new construction)

### Lead Types
- Configurable in Settings > Lead Types
- Define custom categories for incoming leads (e.g., "Website Inquiry", "Referral", "Repeat Customer")

### Prospect Lifecycle
1. New prospect enters the funnel (manually created or from online booking)
2. Classified by temperature and driver
3. Follow-ups are scheduled and tracked
4. Prospect converts to a quote/project or is marked as lost

### Follow-up System
- Each prospect can have scheduled follow-ups with due dates
- Follow-up types: Call, Text, Email, Visit
- Follow-ups appear in the prospect detail and can include notes
- Overdue follow-ups are highlighted for attention

### Prospect Metrics
- Active prospects count
- Pending actions / overdue follow-ups
- Potential revenue in pipeline
- Conversion rates and sales leaderboard

---

## ITEMS (LINE ITEMS)

### What is the Items Page?
The Items page (sidebar: "Items", URL: /crm/items) is a centralized catalog of all line items used across quotes, invoices, and work orders.

### Purpose
- Manage reusable line items with descriptions and default pricing
- When creating a quote or invoice, you can pull items from this catalog
- Keeps pricing consistent across the team
- Items can be equipment, labor, materials, or services

---

## GOALS & REVENUE TRACKING

### What is the Goals Page?
The Goals page (sidebar: "Goals", URL: /crm/reports) tracks daily and month-to-date (MTD) revenue performance against targets.

### Revenue Categories Tracked
- **Service Revenue**: Income from service/repair work orders
- **Install Revenue**: Income from equipment installations
- **Maintenance Revenue**: Income from maintenance agreements

### Features
- Set monthly revenue goals per category
- Track daily progress toward monthly targets
- View team-wide and individual technician performance
- Visual progress bars and charts showing MTD vs. goal
- Goals are pre-populated for all 12 months of the year

---

## MARKETING

### What is the Marketing Page?
The Marketing page (sidebar: "Marketing", URL: /crm/marketing) provides tools for customer outreach and marketing campaigns.

### Features
- Manage marketing campaigns and customer communications
- Track campaign performance and customer engagement

---

## SALESBOOK (DIGITAL PRICE BOOK)

### What is the Salesbook?
The Salesbook (URL: /price-book) is a digital, interactive flipbook that sales reps use during in-home consultations. It replaces the old printed/PDF sales binder.

### How It Works
- Pages 1-12 are static introductory pages (company info, certifications, warranties, etc.)
- After page 12, the book dynamically generates product pages from the live pricebook database
- Products are organized by unit type (Air Conditioner, Heat Pump, Gas Furnace, etc.) with tier groupings (Best, Better, Good, Budget)

### Product Pages Show
- Equipment model numbers and images
- Pricing by tonnage/size
- Monthly payment options
- Tier-specific features and benefits
- Elite bundle options and crawlspace encapsulation tiers

### Navigation
- Table of Contents panel on the left for quick navigation
- Zoom controls for in-home presentations on tablets
- Page flip animation for natural book-like feel

### Salesbook Directory
- Admins manage the table of contents in Settings > Salesbook Directory
- Each entry has a section name and page number
- Entries can be reordered by dragging, edited inline, or removed
- The directory entries appear as the "Contents" panel in the salesbook viewer

### Important
- The salesbook is public-facing (no login required) — designed for sales reps to show customers
- Product data comes from the pricebook database and updates automatically when prices change

---

## ANNOUNCEMENTS

### What are Announcements?
Announcements are company-wide messages that appear as modals/banners for all CRM users when they log in.

### How They Work
- Admins create announcements with a title and message
- Announcements appear as a modal or banner when users access the CRM
- Useful for company updates, policy changes, or important notices

---

## REVIEW REQUESTS (AUTOMATED)

### What are Review Requests?
The system automatically sends Google review requests to customers after service is completed.

### How It Works
- A background scheduler runs every 15 minutes checking for recently completed work orders
- When a qualifying work order is found, the system sends a review request via SMS to the customer
- The message includes a link to leave a Google review
- Customers are not asked for a review more than once every 6 months (cooldown period)
- This is automated — no manual action required
- Can be enabled/disabled globally in system settings

---

## WEATHER IMPACT TRACKING

### What is Weather Impact?
A background system that correlates local weather data with inbound call volume to help predict demand.

### Features
- Tracks daily high/low/average temperatures
- Correlates with call volume and work order creation
- Helps anticipate busy periods (e.g., first hot day of summer = AC service spike)
- Data refreshes automatically every 6 hours

---

## FLEET TRACKING (BOUNCIE GPS)

### What is Fleet Tracking?
Integration with Bouncie GPS devices for real-time vehicle tracking of company trucks.

### Features
- See live location of all company vehicles on a map
- Assign vehicles to specific technicians
- Track vehicle movement and trip history
- Configure in Settings > Fleet Tracking
- Syncs automatically every 5 minutes

---

## NOTIFICATION CENTER

### Settings > Notifications (URL: /crm/settings/notifications)
Admin-only org-wide notification oversight: a feed of EVERY notification the system has sent anyone (work orders assigned, payments, mentions, task assignments...) with filters by person, type, and search; a registered-devices counter showing whose phones can receive mobile push; and a "Send a notification" composer — pick everyone or one person, write a title + optional message, and it lands in their in-app notification drawer AND as a push notification on any phone with the GHQ app (delivered by the APNs bridge within ~20 seconds).

---

## COMPANYCAM INTEGRATION

### What is the CompanyCam integration?
CompanyCam projects sync into the CRM as photo AND video references (Settings > CompanyCam, URL: /crm/settings/companycam). Projects are matched to CRM customers by ADDRESS (street number must match) or by CUSTOMER NAME (the project name matches exactly one customer — ties between same-named customers only resolve if the street number also agrees); each matched project's photos/videos appear in that customer's Files/Photos everywhere in the CRM and mobile app. The media stays hosted on CompanyCam's CDN — nothing bulky is copied into the database.

### How it works
- Instant: CompanyCam webhooks (photo.created, video.created) push new media into the CRM within seconds; a 15-minute background reconciliation sync (plus a "Sync now" button) catches anything missed, auto-matches projects to customers, and imports photo/video references
- Projects the auto-matcher isn't sure about show as "unmatched" in TWO places: the settings page, and the Media page's "Unmatched" tab (Media > Unmatched) which lists each unmatched CompanyCam project as a card with its name, address, item count and creators, previews its photos/videos live from CompanyCam, and (for owner/admin/supervisor) offers "Create customer" (pre-filled from the project's name/address — creates the CRM customer, links the project, and imports everything in one click), "Match existing" (search + link), or Ignore
- Two-way: new photos uploaded in the CRM/mobile app for a linked customer are pushed up to the matching CompanyCam project automatically
- Deletes never propagate in either direction
- Requires the COMPANYCAM_API_TOKEN environment variable on the server

---

## QUICKBOOKS INTEGRATION

### What Syncs
- **Customers**: Bidirectional sync with QuickBooks Online
- **Invoices**: Created in CRM, synced to QuickBooks
- **Payments**: Recorded in either system, synced both ways

### QuickBooks Classes
Classes route revenue to proper income accounts for P&L reporting:
- Service - Residential / Service - Commercial
- Install - Residential / Install - Commercial
- Maintenance - Residential / Maintenance - Commercial
- Install - Crawlspace (special category)
- Discount - Promotional / Discount - Maintenance

### Class Assignment
- Based on property type (residential/commercial) + category (service/install/maintenance)
- Property managers must manually select property type per location
- Advanced mode allows per-line-item class override

### Income Accounts
- Parent accounts: Service, Install, Maintenance, Discount
- Sub-accounts under each: Residential, Commercial
- Revenue routes to appropriate sub-account based on class

### QuickBooks Settings
- Managed in Settings > QuickBooks Integration
- Control sync frequency, class mapping, and account assignments

---

## USER ROLES

### Role Permissions
- **Owner**: Full access, can change user roles
- **Admin**: Full CRM access, cannot change roles
- **Supervisor**: Admin-level desktop + enhanced mobile (view all techs, self-assign)
- **Sales**: Customer/quote management, pipeline visibility
- **Tech**: Mobile app only, view assigned work orders

### Mobile App Access
- Techs and Supervisors use the mobile PWA
- Daily agenda shows assigned work orders
- Photo capture, time tracking, checklist completion
- Offline mode with background sync

---

## MESSAGING

### Dashboard Features
- Three-panel interface: Inbox, Thread, Contact sidebar
- View all customer conversations
- Filter by tags, assignment, status

### Automated SMS
- Maintenance reminders (10-day and 5-day before visit)
- Invoice payment links when auto-invoice is sent
- Work order status updates (en route, on site)
- Review requests after work order completion

---

## PHONE

### What is the Phone Page?
The Phone page (sidebar: "Phone", URL: /crm/phone) provides integrated calling features for the CRM.

### Call Log
The Phone page keeps a shared call log: each entry records who called (any name — the caller doesn't have to be a CRM customer), what the call was about, an optional phone number, a category tag (service, install, sales, maintenance, billing, other), and whether it's billable. Entries can carry follow-up tasks and comment threads.
Layout: a "Today" card on top, then **History** — every past call in ONE scrolling list, newest first under day headers; older pages load automatically as you scroll, so nobody needs to know the date to browse back. The funnel-icon filter popover can still jump straight to one specific day, or narrow by tag / billable-only; the search box finds calls by caller name, phone number, or keyword.

### Logging a call through Gibbs
Gibbs can add an entry to TODAY's call log as an approval-gated action (log_call) — useful when someone on the road answers the phone and dictates what the call was about right after hanging up ("log a call from Mrs. Jenkins, her heat pump is icing up again"). Gibbs prepares the entry (caller, summary, optional phone/tag/billable) and nothing is saved until the user approves the card. The entry lands on the Phone page's log for today under the approving user's name.

### Work orders through Gibbs (create, edit, checklists)
- Gibbs sees EVERY checklist template live (a list_checklists lookup: name, visit type, subtype, including the "ANY" general bucket) and pins the right one onto work orders he creates — when several templates fit the job's type/subtype (e.g. "Repair AC" vs "No Cool") he asks which one, exactly like the dispatch UI does; he never silently picks the first
- Gibbs can also EDIT existing work orders (update_work_order, approval-gated like everything else): retitle, reschedule (Eastern times), change priority or subtype, reassign (exact teammate pinned — ANY active teammate works, office/admin staff included), swap the checklist, or update dispatch notes. Completed and cancelled work orders are frozen — the server refuses edits on them, matching the app's own rules. Schedule/assignee changes notify the assigned tech like normal dispatch moves

### Sales leads through Gibbs
Gibbs can put customers into the Lead Funnel and keep their leads current — both approval-gated:
- create_lead — adds a customer to the funnel with deal value, temperature (hot/warm/cold), stage, assigned salesperson ("assign me" works — Gibbs knows who it's talking to), and notes. The customer must exist in the CRM first (Gibbs can propose creating the customer and the lead together). If the customer already has an open lead, Gibbs updates it instead of stacking a duplicate.
- update_lead — edits the customer's lead: move it through stages (new → contacted → quote sent → negotiating → won/lost), change temperature, value, salesperson, or notes; marking it lost records the reason. Changes show before/after on the approval card, and nothing is saved until approved.

Gibbs texts and emails reach CUSTOMERS and TEAM MEMBERS alike — "text Chandler that the parts arrived" or "email Kylee the schedule" works: Gibbs looks the person up on the staff roster (every active role including office/admin staff, with their phone and email) and the send goes to their number/address on file, approval-gated like any send. "Text me" works too — Gibbs knows who it's talking to. If a teammate has no phone/email on their user record (Settings → Users), the send is refused with a clear message.
Gibbs can also BUILD company setup, approval-gated like everything else, but marked on the approval card with an amber "Company setup" chip because these shape how the whole team works (day-to-day actions carry a slate "Day-to-day" chip; texts/emails a maroon "Sends to customer" chip). Builder actions require supervisor, admin, or owner to approve — techs and sales can ask, but the server refuses their approval:
- create_checklist — Gibbs composes a full checklist template from a description ("build me a no-heat service checklist"): sections, ordered questions with the right answer types (yes/no, text, selects with options, multi-select), required flags, help-text scripts, and required photo steps. It lands in Settings → Checklists ready to fine-tune on the canvas, and auto-assigns to matching jobs like any checklist.
- create_item — Gibbs adds a price book item (name, sell price, optional cost/type/category/unit/part number). Gibbs never invents prices — it confirms the sell price first. The item is immediately available to quotes and invoices.

---

## ACTIVITY (TASKS)

### What is the Activity Page?
The Activity page (sidebar: "Activity", URL: /crm/tasks/board or /crm/tasks/mine) is the team's task list, Google-Tasks style. Tabs: My Tasks, Everyone (with a per-person filter), Notifications, and Comments (open pin comments across the CRM). A quick-add bar (title + due date + assignee), round check-off circles with a collapsible Completed section, and clicking a task opens a slide-over detail panel where everything edits in place: title, assignee, due date, priority, notes, and a subtask checklist.

### Task comments
Every task carries its own comment thread inside the detail panel (open the task; Comments sit under Subtasks). Type @ to mention a teammate — a bare @ lists the whole active team to pick from (same live user list as the assignee dropdown) — and the mentioned person gets a notification (in-app, and phone push if they have the app) that opens that exact task. Authors can edit/delete their own comments (admins/owners can delete any). The SAME thread shows on mobile: Field app → Tasks → open a task → Comments at the bottom of the sheet, so techs can read and reply from the field.

---

## NOTIFICATIONS

### What is the Notifications Page?
The Notifications page (sidebar: "Notifications", URL: /crm/notifications) shows all alerts and notifications for the current user.

### Notification Types
- Tagged comments where you were mentioned
- Work order status changes
- Quote acceptance/decline alerts
- Agreement renewal reminders
- System alerts and announcements

---

## TIME TRACKING

### Clock In/Out
- Technicians clock in/out from mobile app
- Optional: Link time entry to specific work order
- Add notes to time entries

### Admin View
- CRM Settings > Time Logs
- Filter by technician, date range
- Edit/adjust entries
- Export to CSV

---

## COMMON QUESTIONS

### "What's the difference between auto invoice and pay per visit / pay on visit?"
When creating a maintenance agreement, you choose how payments are collected:
- **Auto Invoice (autopay)**: The system automatically sends invoices and the customer pays online via credit card. No technician involvement needed for payment.
- **Pay on Visit (pay per visit)**: The technician collects payment in person during the maintenance appointment. No automatic invoices are sent. Use this for customers who prefer to pay cash or check on-site.

### "What happens when I mark a work order as complete?"
The work order status changes to "Completed". If linked to a maintenance agreement, the visit is marked complete. No automatic invoice is created - you create invoices separately. An automated Google review request may be sent to the customer via SMS shortly after completion (if not already requested in the past 6 months).

### "Why isn't my agreement sending automatic invoices?"
Check: 1) Status must be "Active" (not Pending), 2) isInitialCycle must be false, 3) Billing preference must be "Auto Invoice" not "Pay on Visit", 4) nextInvoiceDate must be reached.

### "How do I collect payment for a maintenance visit?"
Two options: 1) For auto_invoice agreements, invoices are sent automatically and customer pays online. 2) For pay_on_visit agreements, the technician collects payment on-site and records it manually.

### "What's the difference between a Work Order and a Project?"
Work Orders are individual appointments/visits. Projects are larger scope containers ($5k+) that can contain multiple work orders. Use projects for multi-phase installations; use work orders for single visits.

### "How do I convert a quote to an invoice?"
After the quote is accepted: 1) Go to the quote detail page, 2) Click "Create Invoice from Quote", 3) Review and adjust line items if needed, 4) Save and send the invoice.

### "How do I create a new project?"
Go to Projects page, click "New Project", fill in the customer, title, project type, start date, and end date. All projects require date ranges so they appear on the calendar.

### "What are the project statuses?"
Projects follow this flow: New → Equipment Ordered → Equipment Arrived → In Progress → Completed → Closed. When you add equipment info to a new project, it automatically moves to "Equipment Ordered".

### "How do the commenting/tasks on any page work?"
These are **Tagged Comments** (page notes). Click the comment icon (speech bubble) in the bottom-right corner of any CRM page. You can leave notes specific to that page and tag/mention other users. Tagged users get a notification. Comments can be resolved when handled. It's like leaving a sticky note on any page for your team.

### "How do I track my sales goals?"
Go to the Goals page (sidebar: "Goals"). It shows daily and month-to-date revenue for Service, Install, and Maintenance categories. You can set monthly targets and track progress. The page shows both team-wide and individual performance.

### "How do I manage prospects/leads?"
Use the Lead Funnel page (sidebar: "Lead Funnel"). It's a Kanban board where you can track prospects through your sales pipeline. Classify leads by temperature (Hot/Warm/Cold) and driver. Schedule follow-ups with due dates to stay on top of each prospect.

### "Where is the salesbook / price book?"
The Salesbook is at /price-book (or click "Price Book" from the main app). It's a digital flipbook for in-home sales presentations. Pages 1-12 are intro/company pages, then it shows live product pricing from the database. Use the table of contents to jump to specific sections.

---

## ONLINE BOOKING

### How customers book online
The online booking page is available at **{your-domain}/book** — simply append "/book" to the app's domain (e.g., https://yourcompany.ghvactools.com/book). There is NO settings page, admin panel, or configuration required for this URL — it works automatically.

### What the booking form collects
- Customer name, phone number, email address
- Service address
- Service type (service call, maintenance, install inquiry, etc.)
- Preferred appointment time / scheduling notes

### Where bookings go after submission
- A new Work Order is automatically created with status **Scheduled**
- The work order lands in the **Dispatch Board → Unassigned Queue** under "Needs Scheduling"
- There is **no auto-assignment** or round-robin — all online bookings must be manually assigned by an admin dragging them onto a technician slot
- An admin will see the new unassigned work order the next time they open the Dispatch Board

### Important: No settings page for booking
There is **no** "Settings → Online Booking", "Settings → Customer Portal", or "Settings → Booking Link" page. The booking link is always {domain}/book and requires no configuration.

---

## DISPATCH BOARD

### Overview
The Dispatch Board is the scheduling hub for all technician work orders. Access it via Dispatch Board in the CRM sidebar (URL: /crm/dispatch).

### Views
- **Day view**: The primary scheduling view — a timeline grid showing all technicians as rows and time slots as columns (6 AM to 10 PM in 30-minute increments)
- **Week view**: Compact overview of the entire week
- **Month view**: High-level calendar view
- **Trucks view**: Vehicle-focused view

### Day View — How scheduling works
1. The timeline shows one row per technician
2. **Unassigned Queue** sits below the timeline grid — it lists all work orders that have no technician assigned, grouped by stage (e.g., "Needs Scheduling")
3. Drag a work order card from the unassigned queue up onto a technician's row at the desired time slot to assign it
4. Once placed on the timeline, the work order is assigned to that technician for that time

### Side Panel
- Clicking any work order card (in the queue or on the timeline) opens a **detail side panel** on the right side of the board
- The board automatically shrinks to make room for the panel — the panel is not an overlay
- The panel header color indicates the work order status:
  - **Amber**: Pending / Scheduled
  - **Blue**: Dispatched / En Route / Traveling
  - **Green**: On Site / Working
  - **Slate/Gray**: Completed
  - **Rose/Red**: Cancelled

### Unassigned Queue details
- Shows all work orders with no assigned technician
- Includes online bookings from /book as well as manually created work orders left unassigned

### No auto-dispatch / no auto-assignment
There is **no** automatic dispatch, auto-assignment, or round-robin routing in the Dispatch Board. All assignment is done manually by dragging cards.

### Dispatch Board view tabs
- Day / Week / Month — the schedule grid
- **Techs** — live read of everyone's time clock for the selected day: who's on the clock right now (category + since when), stacked bars and per-category totals across the mobile time categories (Job site, Drive, Shop, Training, Meeting, Break, Other), who's clocked out, and who hasn't clocked in
- **Trucks** — live fleet map (Bouncie GPS)

### Gibbs folder in Documents
The Documents app has a "Gibbs" folder: a readable "Gibbs knowledge & policies" page (auto-generated each deploy) plus a Markdown subfolder holding the raw knowledge file and the team-editable "Payments & fees policy" document Gibbs reads live.

### Mobile Work Orders directory
- Mobile → More → Work Orders (/mobile/work-orders): search EVERY work order company-wide by job title or customer name, filter by visit type (Service / Maintenance / Install / Sales — metal badge pills), tap through to the job's detail page

### Mobile Quotes & Invoices directories
- Mobile → More → Quotes (/mobile/quotes): every quote company-wide, newest first — filter by status, floating search (quote number / customer / title), tap through to the quote detail page (preview, PDF, send by email/SMS, Present to Client, accept/decline)
- Mobile → More → Invoices (/mobile/invoices): billing across the company — filter by status and source (created in GHQ vs imported FieldEdge history), floating search, tap through to the invoice detail page (send, record cash/check, Take Card Payment via QR the customer scans and pays with Apple Pay/Google Pay/card)
- ALL roles including techs can create quick quotes from the mobile "+" button (New Quote); New Invoice / New Customer / New Job stay supervisor-and-above
- QUICK QUOTES CAN BE EDITED ON MOBILE: the quote detail page shows an Edit button (quick quotes in draft/sent/viewed — accepted/converted are locked) that opens /mobile/quotes/{id}/edit with the same line-items editor as the create flow, prefilled: change title (sales-and-above; techs see it read-only), add/edit/remove lines, price-book picks, optional add-on toggles. Saving replays the diff through the per-line endpoints so totals recompute server-side. Discount lines ride along read-only (managed from desktop's Discounts dialog) but still count in the shown total. Techs can edit lines too — line-item editing is tech-and-above, matching creation
- Creating a quote or invoice from INSIDE a job (the job's Quote/Invoice tabs) opens the exact same full create page as the "+" button with the job pre-selected — no customer/work-order picking. "Create from Quote" pre-fills the invoice's line items from an accepted quote.
- On the invoice create page, picking "Preventative Maintenance" from the price book opens the maintenance-agreement setup (systems count with tiered $229/-$10 pricing, contract date, billing preference, auto-renew, pay-now) instead of adding a plain line item
- The mobile quote detail page is a back-swipe page (floating back arrow, edge-swipe returns to the Quotes list) with a Preview sheet that renders the same industrial document the customer sees on the public quote page (maroon accent bar, Prepared for, ~$/mo financing estimate on install quotes)

### Mobile Call Log
- Mobile → More → Call Log (/mobile/call-log): the SAME office phone log as the CRM's Phone console — browse recent days (collapsible, entry counts) and "Log a Call" from a bottom sheet: caller name, phone, what it was about, tag (Service/Maintenance/Install/Sales metal badges), billable toggle
- Mobile Inbox conversations support iMessage-style swipe-to-delete: swipe a conversation left past halfway (red trash reveals) to delete the local thread; Textline keeps its provider copy, and a new inbound text starts a fresh conversation

### Mobile Checklist Gallery
- Mobile → More → Checklist Gallery (/mobile/checklists): a READ-ONLY viewer of every checklist template, grouped by visit type (Service / Maintenance / Install / Sales metal badges) — each shows its work-order subtype, step-by-step questions (with section phases, answer types, required markers, help text) and required photo steps. Editing still happens only in CRM Settings → Checklists.

### Mobile Guide
- Mobile → More → Guide (/mobile/guide): a built-in guide to the mobile app (tabs, the + create button, Gibbs, back-swipe and hold gestures) plus a badge reference explaining every metal badge — roles, visit types, time-clock categories, customer types, message contacts, and the avatar-with-role-badge composition

### Mobile media capture & markup
- On the mobile Media page, tapping one of today's jobs opens the camera immediately (photo or video)
- Captured photos open in a Markup editor first — draw freehand, arrows, and text stamps in several colors (CompanyCam-style) — then upload; videos upload as-is

---

## CRM NAVIGATION

### Sidebar pages (what actually exists)
Every page in the CRM sidebar:

| Section | Page | URL |
|---------|------|-----|
| Main | Dashboard | /crm/dashboard |
| Main | Dispatch Board | /crm/dispatch |
| Main | Phone | /crm/phone |
| Main | Inbox — Messages (SMS) | /crm/messaging |
| Main | Inbox — Mail (Gmail) | /crm/mail |
| Admin | Customers | /crm/customers |
| Admin | Agreements | /crm/agreements |
| Admin | Quotes | /crm/quotes |
| Admin | Invoices | /crm/invoices |
| Admin | Media (photo & file gallery) | /crm/photos |
| Operations | Work Orders | /crm/work-orders |
| Operations | Environment Monitoring | /crm/analytics |
| Operations | Projects | /crm/projects |
| Operations | Activity (Tasks) | /crm/tasks/board |
| Operations | Rebate Programs | /crm/rebate-programs |
| Operations | Signatures (e-sign) | /crm/esign |
| Operations | Items | /crm/items |
| Sales | Lead Funnel | /crm/prospect-funnel |
| Sales | Salesbook | /crm/salesbook |
| Other | Goals | /crm/reports |
| Other | Settings | /crm/settings |

Not in the sidebar but real CRM pages: Notifications (/crm/notifications, bell icon; the bell's side drawer has Mark all read AND Clear all buttons — Clear all deletes every notification for that user; completing a task someone assigned you notifies THEM, type "Task completed"; task rows in Tasks show "from {name}" so it's clear who assigned what), Install Planner (/crm/install-planner), Checklist Canvas (/crm/checklists, reached from Settings → Service Checklists), Marketing Automations (/crm/marketing).

### The GHQ app suite (beyond the CRM)
The signed-in home screen at / greets the user and shows role-filtered app tiles:
- **CRM** (/crm) — everything above
- **Field** (/mobile) — the tech mobile app: agenda, jobs, photos, time clock
- **Documents** (/documents) — company file manager: Drive/Library folders, categories, upload by drag-and-drop, star/rename/move/archive, image & PDF preview, storage stats
- **Accounting** (/accounting) — owner/admin/supervisor only: dashboard KPIs (MTD revenue/expenses/net, A/R with aging), statements (P&L, Revenue, Expenses, A/R Aging, Top Customers), an expense ledger, a chart of accounts, and the Reports workspace (Report Builder, Custom Builder with data source/columns/group-by/filters, Saved Reports with CSV export, print, sharing, pinning, recurring email). /reports redirects here.
- **Marketing** (/marketing) — owner/admin/supervisor/sales: Dashboard, Campaigns (drip-sequence wizard: template → audience → sequence → launch), Audiences (segment builder over live CRM data with include/exclude filters and live count preview), Templates (Email/SMS/call-script gallery with a block-based visual email editor and merge fields like {{first_name}}, test-send), Automations, and Lead Sources (live CRM attribution with cost/ROI). Integrations, Performance, and Settings tabs are still "Coming online" placeholders.
- **Customer Portal** — customer-facing

### Settings sub-sections (what actually exists inside Settings)
The Settings page at /crm/settings contains these sub-sections:

**Team**
- **Users & Roles** — manage team members, assign roles (Owner/Admin/Supervisor/Sales/Tech)
- **Time Logs** — view, edit, and export technician time clock entries
- **Gibbs** (/crm/settings/gibbs, owner/admin only) — oversight for the assistant, three tabs: CONVERSATIONS (read any team member's Gibbs chats, read-only — same data as the assistant's review mode; approvals always stay with the chat's owner), ACTIONS (every action Gibbs proposed or ran across the whole team — who, what, when, outcome Ran/Awaiting approval/Dismissed/Replaced, with links to what was created; filter by user), and WHAT GIBBS CAN DO (the full capability list — every approval-gated action and live lookup — plus an UPDATES timeline of shipped and planned Gibbs features)

**Sales & Operations**
- **Lead Types** — configure lead categories for the sales funnel
- **Lead Classification** — set up lead temperature and driver classifications
- **Work Order Subtypes** — customize work order sub-categories
- **Service Checklists** — configure service call questionnaires by service type (opens the Checklist Canvas)
- **Package Pricing** (/crm/settings/packages) — TWO tabs, with a PRICING GIBBS side panel that slides in over the right edge of the page WITHOUT moving the content (toggled by the Ask Gibbs button in the header; small screens open the full assistant instead): the SAME Gibbs brain and the SAME approval rules, scoped to pricing work, with live screen context so "this package" refers to whatever is selected. Panel conversations file into the shared "Pricing" space and appear in the main nav Gibbs's sidebar — the nav Gibbs remains the primary assistant and sees everything. "Costs & Catalog": PACKAGE EQUIPMENT (master-detail: one Filters popover holds system type (SHP/GP/PHP/etc.), tier (Essential/Premium/Ultimate/...), tonnage, and an Unmatched-only toggle (active count on the button, Clear filters inside), plus free search by package/model; pick any active proposal-builder package → its exact models with images costed live from the catalog (every card is EDITABLE — hover pencil, or a dashed Add tile for empty slots: change the model number, the description proposals show, and the image via upload; prices never move from a card edit); an ADD PACKAGE button in the toolbar and a DUPLICATE… button in the breakdown rail create whole new packages via the same New Package dialog the builder's edit mode uses; FINANCING MATH sits under the package card — the stored "as low as" monthly, its effective factor, and the app-wide GreenSky-program estimate (12.99% APR · 120 mo); the right rail is the COST BREAKDOWN estimate waterfall: price − equipment − labor − materials − commission − financing buydown − overhead = estimated profit with margin % vs target, segmented share bar, a "suggested price at target margin" guidance line, and COST DRIFT baked in — when live equipment cost moved since the package was last priced it shows the drift with "Keep price" (re-baseline) and "Set price…" (new total + monthly with a GreenSky-program suggestion); that Set price flow is THE way package prices are changed; a FIX MATCHES workbench (amber button, or click any part's "not in catalog") lists every unmatched model string with usage counts and scored catalog suggestions — per row: map to a catalog model, search the catalog, add it to the catalog with a cost (auto-matches), clear junk placeholders, or skip; one Apply runs the batch; Gibbs can do this conversationally via the unmatched_package_models lookup + the remap_package_models BUILDER action, approval-gated like all actions). Below it the JOB COST MODEL (crew hours + per-system-type overrides, loaded $/hr rate, materials % of equipment, commission %, buydown %, overhead %, target margin % — edits preview the waterfall LIVE, Save persists; estimates only, prices never auto-change; Gibbs answers economics via the package_economics tool incl. whatIf scenarios; plus COSTING OVERRIDE GROUPS — named groups that give chosen system types and/or specific packages their own numbers, e.g. GP installs at a different labor rate than SHP: blank fields inherit the shop defaults, a package listed directly beats a system-type match, and any covered package's breakdown shows an amber "Custom costing — {group}" panel listing EXACTLY which values changed vs the shop defaults, with amber dots on the affected waterfall lines), then the EQUIPMENT CATALOG (every supplier model + cost, searchable, DOWNLOADABLE any time as a spreadsheet via the Download button; costs are READ-ONLY by hand — they only change via price-file uploads; retire/restore and add-model are available; new brands are just rows — no development per brand). "Proposal Builder" (middle tab — THE place to add packages from Settings): PACKAGES BY SECTION shows every package as a foldable tree of the builder's four layers — collapsible SECTION headers, collapsible TIER groups inside, then size · level rows — with a "Create package" button (blank, starts at layer 1), "Add to {section}" and "Add to {tier}" buttons scoped to where you clicked, Expand/Collapse all, and Duplicate on every row; below it the SECTION MANAGER reorders/renames/re-blurbs/hides the builder's system-type sections (new types appear automatically once their first package exists). Save buttons across pricing settings stay DISABLED until something actually differs from the saved state — reverting your edits re-disables them. "Price File Update": upload the supplier flat file (CSV/Excel; title/blank rows handled automatically) → reviewed four-bucket diff — price changes, new models, missing/discontinued models, and MODEL SUCCESSIONS (confirming swaps the model number inside every package; names, images, and prices stay untouched) — with journaled import history that archives the EXACT uploaded file for re-download (download icon on each history row). REMOVED 2026-08 (do NOT claim these exist): the CSV package import, bulk % price adjustments, and the editable price table — repricing is per-package via Set price in Package Equipment.
- **Dispatch Board** — set the dispatch grid time increment and choose which staff appear on the board
- **Proposal Templates** — reusable proposal templates with merge fields and image library

**Financial**
- **Payment Settings** — configure Stripe, financing link (GreenSky URL), and payment options
- **Usage & Costs** (/crm/settings/costs, owner/admin only) — internal cost tracker: month-to-date estimated spend across AI (Gibbs tokens + Whisper voice minutes, self-metered per call), Render hosting plan, Neon database storage, plus manual flat monthly costs for services without APIs (e.g. Textline); 30-day AI spend chart and a Refresh Providers button
- **Materials Catalog** — manage materials and parts pricing
- **QuickBooks Integration** — QuickBooks Online sync settings and class mapping

**Data & System**
- **Import Data** — import customer or equipment data from CSV
- **Fleet Tracking** — Bouncie GPS vehicle tracking integration
- **Sensors** (/crm/settings/sensors) — the control room for environment monitoring: every Govee sensor in one table (live reading, online dot, threshold summary, a Monitoring on/off switch that pauses polling, and a Settings button for per-sensor name/location/mapping/thresholds/calibration), plus the ALERT NOTIFICATION POLICY — which roles get notified (checkboxes, default Owner + Admin), how long a sensor must be continuously offline before an offline alert opens (default 30 min) and back online before it clears (default 10 min), and re-notify cooldowns per sensor+alert type (default 6h offline / 1h temp-humidity, 0 = notify every alert). Also shows the last 30 alerts with severity/status and whether each SENT a notification or was MUTED by cooldown. Saving applies within a minute — no redeploy.
- **CompanyCam** — address-matched CompanyCam project/photo sync (two-way references)
- **Salesbook Directory** — manage the table of contents entries for the digital salesbook
- **Customer Portal** — control whether portal profile edits sync straight into the CRM or wait for review; includes the Portal Access Monitor: every customer bucketed by Logged in / Never logged in / No account (with last-login dates, search, and tap-through to the customer)
- **Appearance** — light/dark theme for the CRM
- **System Tools** — system-level configuration and utilities

### Public-facing pages (outside the CRM)
- **Online Booking**: {domain}/book — customer-facing booking form (not in the sidebar, no login needed)
- **Customer Portal**: {domain}/portal — customers view/pay invoices, review quotes, and see agreements + service history (phone/email + password login)
- **Quote Viewer**: {domain}/quote/{id} — customer views and accepts/declines a quote
- **Invoice Viewer**: {domain}/invoice/{id} — customer views and pays an invoice
- **Salesbook**: {domain}/price-book — digital flipbook for sales presentations (no login needed)

---

## MEDIA (PHOTO & FILE GALLERY)
The Media page (/crm/photos, sidebar: Admin → Media) is a live company-wide gallery of every photo and file uploaded against customers — job photos from techs, documents, checklist photos. It refreshes automatically every 10 seconds ("Live" indicator). Features: search by file name/customer/uploader; tabs for All, Photos, Documents, Checklist Photos, Recent; Grid or List views with thumbnail zoom; filters by customer, uploader, and date range; Google-Photos-style multi-select with bulk Download and bulk Delete; full-screen lightbox viewer for images and PDFs; an Upload button that attaches files to a chosen customer.

## MAIL (GMAIL INBOX)
The Mail page (/crm/mail, part of Inbox) is a full Gmail client inside the CRM via Google Workspace OAuth — each user connects their own Gmail with the Connect Gmail button. Thread list with unread dots and Inbox/Unread/Sent folders, auto-sync every few seconds, customer identity strip linking to the CRM record (or a "Not in CRM" badge), sanitized HTML bodies with inline images and attachment viewing, Archive/Delete, inline reply with attachments, and a Gmail-style Compose panel with To/Cc/Bcc autocomplete over CRM customers. A Messages | Mail switcher at the top moves between SMS and email. The forward-arrow button in the Mail header opens Auto-forwarding rules: "mail from sender X arriving in user Y's mailbox re-sends automatically to addresses Z" (e.g. Neighborly Software notifications in Chandler's mailbox forward to Earnest and Gefa). Rules run server-side every few minutes even with the CRM closed, forward each message exactly once (attachments included), can be paused or deleted, and show a recently-forwarded list; admins/owner manage them, everyone can view.

## SIGNATURES (E-SIGN)
The Signatures page (/crm/esign, sidebar: Operations → Signatures) is an in-house e-signature tool. Overview tab shows stats (total/draft/out-for-signature/completed, completion rate, average time to sign, deposits collected); List/Card views show status pills, signing progress, and deposit badges. "New Document" uploads a PDF and opens the editor, where you add color-coded recipients and place Signature, Initials, Full Name, Date, Text, and Payment fields on the pages, optionally set a deposit amount, then Send emails the recipients. Completed documents download as signed PDFs. SIGNING EMAILS ARE PERSONAL: they go out from the sender's own connected Gmail account when they have one (connect under CRM → Mail) — the request comes from their real address, sits in their Gmail Sent folder, and replies land in their inbox; without a connected Gmail it uses any connected account (owner/admin first, same as invoices), and only falls back to signatures@ghvacinc.com via Resend when no Gmail is connected at all. After sending: each recipient card in the editor sidebar has a "Copy link" button (the signing link stays available — share it by text or any channel) and a "Resend" button that re-sends the signing email without resetting a viewed signer; the list page rows also have a copy-signing-link action on sent documents. If a signing email fails to send, the send dialog and the Resend button now show the actual reason (e.g. invalid address or email service problem) instead of a generic message.

## ENVIRONMENT MONITORING
The Environment Monitoring page (/crm/analytics, sidebar: Operations) is a live humidity/temperature dashboard fed by Govee sensors installed at customer properties (e.g. crawlspaces). Overall health status (normal/watch/high/critical/offline), a "Sync now" button, open alerts that can spawn service work orders straight into the dispatch queue, and device mapping that ties each sensor to a customer property. Sensor detail shows live readings, risk badge, a reading-history trend chart with threshold lines, and a Create Work Order button. Sensor management lives in Settings > Sensors (/crm/settings/sensors) — see the Settings section; the same per-sensor settings dialog also opens from a sensor card here via the "Sensor settings" button (name, location type incl. walk-in cooler/freezer, customer/property mapping, alert thresholds — High/Critical RH%, Temp low/high °F, leave blank to turn that alert off, e.g. blank-or-32 low and 45 high for a walk-in cooler — and calibration offsets). Alert notifications go to the roles picked in Settings > Sensors (default OWNER + ADMIN only) and are spam-guarded: an offline alert only fires after the sensor has been continuously offline for the configured window (default 30 min — brief blips are ignored) and clears after it's back online (default 10 min); threshold alerts resolve with a small hysteresis margin; repeat notifications for the same sensor+alert type are muted for a configurable cooldown (default 6h offline / 1h temp-humidity) even if the condition flaps — alert rows still always appear on the dashboard.

## REBATE PROGRAMS
The Rebate Programs page (/crm/rebate-programs, sidebar: Operations) tracks HEAR and HER utility/government rebate cases. Search by client/address/case number; quick filters (All, In Progress, Waiting on Customer, Scope Needed, Approved, Closed); table shows case #, customer, program, status, priority, assignee, workflow step, rebate amount, application date. "New Case" requires the Neighborly case number, then links an existing CRM customer (auto-fills contact info) or manual details.

## CHECKLIST CANVAS
The Checklists page (/crm/checklists, reached from Settings → Service Checklists) opens on a GALLERY of every checklist — cards grouped by visit type showing name, subtype, step/photo counts, and active status. Click a card to edit that checklist on the canvas, or "New checklist" to start one. The Checklist Canvas itself is a node-based visual editor: ordered question steps grouped into collapsible sections, drag to reorder, plus free-floating photo steps (label, instructions, required toggle) that can be linked to specific questions with drag connectors. The canvas's back button returns to the gallery.

## INSTALL PLANNER
The Install Planner (/crm/install-planner) is a capacity-planning board for tentative and sold installs. Calendar view: drag across days to create a hold, drag/resize blocks, cross month boundaries. Timeline view: Gantt-style bars per crew, draggable across dates and crews; crews can be added/renamed/deleted. CLICKING (or tapping) any event — calendar bar, timeline bar, or timeline row — opens its edit dialog: name, dates, customer, crew, estimated value, confidence, notes; sold events edit there too (drag is reserved for tentative ones), and editing a sold event's dates also moves the linked project's schedule. Moving is HOLD-then-drag: press and hold a block ~a third of a second (it highlights with a ring when grabbed), then drag to move or resize — a quick click, even a sloppy one, always edits and never moves the schedule. The dialog's Options menu holds Mark sold, Open project (sold events), and Remove. Blocks carry confidence (High/Medium/Low, dashed) or Sold (solid green) styling; a "Crews/day" setting caps daily capacity. A "Sell" action converts a hold to Sold and creates/links an INSTALL project.

## ACTIVITY (TASKS)
The Activity page (/crm/tasks/mine or /crm/tasks/board, sidebar: Operations → Activity) is a Google-Tasks-style to-do list. Tabs: My Tasks, Everyone (with a person filter), Notifications, and Comments (open page-pin comments across the CRM). Quick-add bar creates a task with title, due date, and assignee; rows check off with an animation and collapse into a Completed section. Clicking a task opens a detail side panel where every field is editable (title, assignee, due date, priority, notes) plus SUBTASKS and a COMMENTS thread — comments support @-mentions (tagged people get a notification), and every comment also notifies the task's creator and assignee automatically. Task notifications deep-link straight to the task: clicking one opens the Activity page with that task's panel already open. The mobile Tasks page (/mobile/tasks) has the same comments thread in its task detail sheet.

## PROPOSAL BUILDER
The Proposal Builder (/crm/quotes/proposal, launched from Quotes) is a step-by-step wizard for building install proposals in front of the customer. Steps: pick the unit/system type → tonnage (skipped for Mini-Split, Ducting, and Crawlspace work) → equipment tier from the price book → review the package. It generates a professional proposal (AI-formatted: package description, what's-included by category, line items, warranties & terms, financing text, next steps) that can be presented, saved as a quote, and printed as a PDF. Templates for the written portions are managed in Settings → Proposal Templates (merge fields + image library). The Exit button returns to Quotes (or to the launching project). BUILDER EDIT MODE (owner/admin/supervisor): an "Edit" toggle in the builder header — OFF by default so the customer-facing flow stays clean — reveals in-place authoring on every step: "New system type" card on step 1 (creating its first package adds the section), "Package in a new tier" on the tier step, "New size" on the tonnage step, dashed "Add package here" tiles plus a per-card DUPLICATE button on the package step, and an "Add the first package" button on the empty state. All of these navigate to the full-page Create/Duplicate Package WIZARD (/crm/settings/packages/new) and return to the builder afterward — note the builder's step position resets on return (the cart is preserved). It is one Create/Duplicate Package WIZARD — a FULL PAGE at /crm/settings/packages/new (not a popup; the header back arrow cancels and a ?back param returns you where you started) — five screens mirroring the builder's own order (1 System, 2 Tier, 3 Size — tonnage/BTU/any denomination, 4 Level, 5 Price): one question per screen, existing values as tappable chips scoped to the layers above (tapping one auto-advances) plus an always-available type-a-new-one field (no dropdowns — every layer accepts brand-new values); the left rail shows all five steps with the chosen value under each and is clickable to jump back and change anything; "Add to {section}/{tier}" opens at the first unanswered layer, Duplicate opens on Price with everything filled; Price screen has total price with a price÷67 monthly estimate and the optional equipment models; duplicates copy models, prices, and images that creates a real pricebook package instantly — no redeploy, and cost drift/catalog matching/costing overrides apply to it like any other package. The system-type step's section names, blurbs, ORDER, and visibility are data too — managed in Settings → Package Pricing → the "Proposal Builder" TAB (Packages by Section with Add/Duplicate everywhere + the section manager; new types appear there automatically once their first package exists; hidden sections disappear from the builder).
KEY CONCEPT — the Elite package: turning Elite ON adds the Elite bundle to the proposal and activates a 20% DISCOUNT on the system price. The Elite core bundles are: (1) 10-Year Labor Warranty ($1,000 — all labor covered, no service call fees), (2) 10-Year Maintenance Plan ($2,290 — annual tune-ups, priority scheduling, filter replacements), (3) Install Upgrade Bundle (priced by tonnage, $1,000–$5,000 — new copper lineset, proper condensate drainage, low-voltage wiring upgrade). The pitch: maximum protection and longevity for the new system, and the 20% equipment discount offsets much of the bundle cost.

## CARE PLANS & PROTECTION BUNDLES
Monthly CARE PLANS (maintenance agreement sign-ups, billed monthly):
- **Essential Care** — $14/mo: 1 tune-up visit per year, 10% member parts discount, no priority service. Basic protection + compliance.
- **Priority Care** — $21/mo: 2 tune-up visits per year, 15% member parts discount, priority service. The core recommended plan.
- **Elite Care** — $30/mo: 2–3 tune-up visits per year, 20% member parts discount, TOP priority service. The premium full-service membership. Benefits of going Elite over the lower tiers: the most visits (catch problems early), the deepest parts discount, and jumping the line when scheduling is tight (which matters most in peak summer/winter).
One-time INSTALLATION PROTECTION BUNDLES (fixed-price add-ons sold with installs):
- **Elite Protection (10 Yr)** — $1,200: 10-year coverage, 3 maintenance visits, 20% parts discount, priority scheduling. Maximum protection + longevity.
- **Advanced Protection (5 Yr)** — $800: 5-year coverage, 2 maintenance visits, 15% parts discount, priority scheduling.
- **Standard Protection (2 Yr)** — $400: 2-year coverage, 1 maintenance visit, 10% parts discount.
- **Basic Protection (1 Yr)** — $200: 1-year coverage, no scheduled visits, 5% parts discount.

## FEATURES THAT DO NOT EXIST IN THIS CRM

**IMPORTANT: The following features do NOT exist. If asked about them, clearly say they are not part of this system.**

- ❌ No "Settings → Online Booking" page
- ❌ No auto-assignment, round-robin, or auto-dispatch of work orders (Settings → Dispatch Board only sets the grid increment and who appears on the board)
- ❌ No "Settings → Widgets" page
- ❌ No automatic stage billing: stages on a progress invoice become due only when the office clicks "Request payment"; nothing is requested or sent on a schedule or when a project changes status
- ❌ No default payment schedule template per job type (every progress invoice starts as Deposit + Remaining balance and the office adds stages by hand)
- ❌ No payment schedule on Custom Install / Custom Service / quick quotes or on ordinary invoices (progress invoices are for Proposal Builder quotes only)
- ❌ A customer cannot change their option after signing and going to the deposit checkout; only the office can reset it ("Reset customer's selection" on the quote)
- ❌ The required deposit stage on a progress invoice cannot be edited, removed or un-requested by anyone
- ❌ No "Public booking URL" field or "booking link" field anywhere in Settings
- ❌ The booking link requires no configuration — it is always {domain}/book

`;
