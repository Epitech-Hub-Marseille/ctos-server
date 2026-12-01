# ctos-server

Express backend for the ctOS console. One process does two jobs:

- management API for the console (REST under `/api/v1`, live updates on `/api/ws/v1`), implementing [ctos-api-contract](../ctos-api-contract)
- device gateway on `/api/ws/device`: encrypted, mutually authenticated link, devices enroll by public key and an admin approves them

Sign-in: built-in local accounts (`LOCAL_USERS`), or LDAP / Active Directory and Microsoft Entra ID when configured. They can be used together.

    npm install
    SESSION_SECRET=<32+ characters> LOCAL_USERS=admin:admin:change-me-please npm run dev
    npm run simulate    # two simulated devices, needs SERVER_PUBLIC_KEY_FILE=data/server-public-key.txt
    npm test

All settings are environment variables, listed in `src/config.ts` and in the manual (ctOS repo, `docs/MANUAL.md`).
Data lives in `DATA_DIR` (device registry and the server key). Keep it private and backed up: losing `server-identity.json` means re-provisioning every device.
