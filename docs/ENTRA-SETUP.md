# Setting up Microsoft (Entra ID) sign-in

The multi-user server signs people in with their Microsoft work account and talks to Azure DevOps **as that person**. No Personal Access Tokens are used, and everybody only sees what their own DevOps account is allowed to see.

You need an Entra admin once (to register the app and, if your tenant requires it, grant consent).

## 1. Register the app
1. Open **Microsoft Entra admin center → Applications → App registrations → New registration**.
2. Name: `Sprint Time Tracker`. Supported account types: **Accounts in this organizational directory only** (single tenant).
3. Redirect URI: platform **Web**, value `https://YOUR-ADDRESS/auth/callback` (the same address as `BASE_URL`, plus `/auth/callback`). For a local test: `http://localhost:8787/auth/callback`.
4. Register. On the overview page copy **Application (client) ID** and **Directory (tenant) ID**.

## 2. Create a client secret
**Certificates & secrets → New client secret.** Copy the secret **value** right away (it is shown once). Note the expiry date; create a new secret before it runs out.

## 3. Allow Azure DevOps access
**API permissions → Add a permission → Azure DevOps → Delegated permissions → `user_impersonation`.**
If your tenant requires admin approval, an admin clicks **Grant admin consent**. Otherwise each user is asked to accept the first time they sign in.

The Azure DevOps organization must be connected to the same Entra tenant (**Organization settings → Microsoft Entra** in DevOps).

## 4. Fill in `.env`
```
BASE_URL=https://YOUR-ADDRESS
ENTRA_TENANT_ID=<Directory (tenant) ID>
ENTRA_CLIENT_ID=<Application (client) ID>
ENTRA_CLIENT_SECRET=<secret value>
TOKEN_KEY=<openssl rand -base64 32>
```

## Troubleshooting
| Message | Cause |
|---|---|
| `AADSTS50011` redirect URI mismatch | The redirect URI in step 1 is not exactly `BASE_URL` + `/auth/callback`. |
| `AADSTS65001` consent required | Admin consent is needed (step 3). |
| `AADSTS700016` / invalid client | Wrong client ID, or the app was registered in another tenant. |
| `AADSTS7000215` invalid secret | Use the secret **value**, not the secret ID; check expiry. |
| Sign-in works but DevOps calls give 401/203 | The DevOps organization is not connected to this Entra tenant, or the user has no access to it. |
| "Your DevOps connection has expired" | The refresh token was revoked or expired (for example after a password change or 90 days of no use). The user signs in again. |
