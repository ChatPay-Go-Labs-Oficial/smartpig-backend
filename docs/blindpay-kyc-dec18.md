# BlindPay KYC December 18 hotfix (production main baseline)

Official contract: https://blindpay.com/changelog/2026-11-27-new-customer-onboarding
Schema: https://api.blindpay.com/doc (downloaded 2026-12-23).

- Create/rejected resubmission must receive explicit nationality and printed ID number; no defaults based on country/CPF.
- Brazilian nationality (not rail) requires actual financial profile + address proof. The new fields are forwarded, not persisted in our DB. Already-created approved customers are not recreated.
- API deploy before new mobile build, otherwise the old whitelist rejects the new fields. Old app cannot finish missing-data KYC, so communicate minimum build once available. No automated deployment or existing customer migration.
- Run both create and resubmit on a BlindPay development instance with synthetic test fixtures, verify provider response plus RFI, and check unchanged existing customer flow. Do not use real PII in CI or logs.
- Native form's estimated annual revenue bands use the official enum; confirm labels/units with BlindPay's dashboard before production. The new wallet ownership/purposes enforcement on Dec 25 is a separate change.
