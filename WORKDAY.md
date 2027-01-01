# Workday

Open the profile menu in Staff Orders and choose **Workday**. The owner sees Approvals, Attendance & salary, Daily summary on reporting plans, and Owner controls. Staff start on their own attendance. All rule switches start off. No change to public activation, existing staff grants, saved profiles or payment provider configuration.

## Approvals

Use Owner controls and confirm with the current owner PIN. Enable individual request types. The discount limit is a rupee amount per staff POS order. Zero requires review for every staff discount. Only a cashier with billing rights can apply the configured allowance. Requests from order takers always need review. An owner's own actions apply immediately and are logged.

* Staff with cancel permission must use Approvals when the cancellation rule is on. Owners can still cancel through the usual Orders screen. An order can have one pending request. Review the reason and amount before confirming. An order change requires rejection and a fresh request.
* Discounts and complimentary food apply once to unpaid, unbilled staff orders with a known original rate and no existing adjustment. Additional food remains chargeable. Finalized bills, room charges and online payments cannot be repriced.
* Approved expenses enter Stock & accounts on the decision date. Petty cash must cover the expense. Staff see only their own requests. Owners see the shared queue. Profile notifications refresh every 45 seconds while the dashboard is visible.

## Attendance and salary

A signed-in staff member clocks in and out. Split shifts are added on the local start date. Select a team member and month to set daily rate, normal hours, overtime hourly rate and weekly off. Rates carry forward until changed. Time worked on the weekly off and minutes beyond normal hours earn overtime. Regular pay is prorated to worked minutes. Pay components round daily to the nearest ₹0.01. Unworked days have no automatic pay.

The owner can close a missed punch, correct a day's total minutes with a reason, record an advance already paid and reverse an incorrect advance before finalization. Lock a completed month after checking all punches. Print the payslip and record an external payment reference only after actual payment. Salary entries neither initiate transfers nor automatically post to cash or expenses. This is time-based wage tracking. Statutory deductions, leave benefits and tax filings are outside this calculation. To end an assignment select Stop rates from this month in an unlocked month. Prior locked payslips stay intact.

## Daily summary

Choose the local delivery time under Owner controls. The backend checks due properties every minute. It records yesterday’s summary once per property and date even with all browsers closed. The latest 31 snapshots appear alongside today’s live estimate. Day close and Stock & accounts supply net receipts, sales and estimated operating results. Cash difference requires a current signed close. Stock is measured at generation. Costs include only posted expenses and configured costs. Late changes remain visible in source reports. Apply the workday_private_reports migration after staff_workday_scope. An eligible private demo can receive dashboard snapshots within its approved test window. External distribution is suppressed for these snapshots.

Dashboard delivery works independently of external providers. Confirm a private destination and recipient consent before selecting a channel. Shared platform recipients are never used. Destination changes block sending until reauthorized. Provider acceptance does not guarantee inbox delivery. Check ambiguous outcomes at the provider. There is no blind resend.

* Email uses the existing notification SMTP settings, the email channel and enabled delivery switch, and the hotel's configured owner email.
* WhatsApp uses the owner's hotel WhatsApp number. Configure DIGEST_WA_TOKEN, DIGEST_WA_PHONE_ID, DIGEST_WA_VERSION and DIGEST_WA_TEMPLATE only on the backend. DIGEST_WA_LANGUAGE defaults to en. Use a Meta-approved template with one text body parameter. See [Meta template messages](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/template-messages).

## Deployment and recovery

Apply staff_workday followed by staff_workday_scope, workday_private_reports and workday_pos_billing, then release backend and frontend in that order. The migrations add four RLS tables and one scoped report capability function. They do not seed records. Keep an active owner and a reporting subscription for scheduled summaries. Disable summary delivery first if needed. Resolve pending requests and turn off approval rules before reverting application builds. Preserve the journals and snapshots for audit. Do not drop the tables or replay approval decisions on rollback.

The POS finalizer checks the approved discount, original item sum, GST, later additions and printed totals in the same transaction. If billing fails, retain the approval and review the order. Never repeat a collection to clear an approval error. To roll back the billing migration, first pause new adjustments and settle open adjusted orders. Restore only the prior task6_finalize_order_family function definition under its existing owner and privileges. Keep issued bills and the journal intact.

Run `node --test tests/staff-workday.test.js` from the backend. The integration suite requires an isolated loopback PostgreSQL 17 instance on port 57419 with CASHIER_PG_PASSWORD and disposable database creation rights. Never point fixtures at a hosted database.
