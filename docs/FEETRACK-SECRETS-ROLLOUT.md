# FeeTrack secret separation (Wave 02)

## Required secrets

| Deployment | Variable | Purpose |
| --- | --- | --- |
| SKF-Karate backend | `FEETRACK_API_KEY` | Proves a request comes from FeeTrack. |
| SKF-Karate backend | `FEETRACK_STAFF_TOKEN_SECRET` | Signs the short-lived staff identity token returned by `login`. |
| SKF-FeeTrack app | `FEETRACK_API_KEY` | Same value as the backend API key. |
| SKF-FeeTrack app | `FEETRACK_SESSION_SECRET` | Signs FeeTrack's own session cookie. |

`FEETRACK_STAFF_TOKEN_SECRET` and `FEETRACK_SESSION_SECRET` must be
independent random values and must differ from `FEETRACK_API_KEY`. Generate
each with:

```bash
openssl rand -base64 48
```

## Fail-closed behaviour

- The backend will not issue or verify a staff token without
  `FEETRACK_STAFF_TOKEN_SECRET`. `login` returns a 503 configuration error.
- FeeTrack will not create a session cookie without
  `FEETRACK_SESSION_SECRET`; login returns a 503 configuration error.
- FeeTrack will not trust an existing cookie when the secret is missing; the
  request is treated as signed out.
- The integration API key is never accepted as a signing secret.

## Rollout order

1. Set `FEETRACK_STAFF_TOKEN_SECRET` on the backend and
   `FEETRACK_SESSION_SECRET` on FeeTrack. Keep the existing API key.
2. Deploy the backend first (it can still verify tokens it issued).
3. Deploy FeeTrack second.
4. Sign in once to confirm login succeeds, then confirm a protected page loads.
5. Rotate any value that was ever shared between the API key and a signing
   secret.

## Local development

The local Karate `.env` does not currently define
`FEETRACK_STAFF_TOKEN_SECRET`, so FeeTrack login fails closed until it is
added. Unit tests stub the variable and do not require real secrets. Do not
commit `.env` values.
