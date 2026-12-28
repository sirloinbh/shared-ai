# Serve the service API on the private network only (#129)

Card: sirloinbh/shared-security#72.

| File | Change |
|---|---|
| `backend/src/service.ts` | A request with `X-Forwarded-For` or `X-Real-IP` gets 403 before the token check |
| `backend/test/service.test.ts` | Both headers, with a good and a bad token |
| `README.md` | Callers use the Docker address |

The callers in `home`, `news-digest` and `dev-career-portfolio` default to `http://shared-ai-api:3111` and set neither header.
