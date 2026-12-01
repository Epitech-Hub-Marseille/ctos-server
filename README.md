# ctos-server

Control server for the ctOS console. It implements the REST and WebSocket contract from [ctos-api-contract](../ctos-api-contract) and adds:

- user sign-in with LDAP / Active Directory and Microsoft Entra ID, mapped to the roles viewer, operator and admin
- device enrollment by public key, approved by an admin
- the encrypted device gateway at `/ws/device`

Settings are environment variables, see `src/config.ts` and the manual in the ctOS repo (`docs/MANUAL.md`).

    npm install
    npm run dev        # needs SESSION_SECRET (32+ characters)
    npm run simulate   # two simulated devices, see src/simulator.ts
    npm test

Data (registry, server key) is kept in `DATA_DIR`. Keep that directory private and backed up: losing `server-identity.json` means re-provisioning every device.
