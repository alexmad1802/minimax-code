---
name: minimax-oauth-accounts
description: Set up and manage MiniMax Token Plan OAuth backups in MiniMax Code, including batches of hundreds of accounts, interrupted sign-ins, and automatic quota failover. Use for questions about accounts.txt, --accounts-file, backup status, and exhausted credits.
displayNames:
  ru: Резервные OAuth-аккаунты MiniMax
descriptions:
  ru: Подключение сотен OAuth-аккаунтов, возобновление входа и переключение при исчерпании квоты MiniMax Token Plan.
---

# MiniMax Token Plan OAuth accounts

Answer in the user's language. Explain the steps using the user's MiniMax region and existing data profile. Run informational checks when helpful. Leave browser approval to the user and make account or provider changes only when requested.

## 1. Check the CLI and primary sign-in

From the repository root, confirm that the built CLI offers `--accounts-file`:

```bash
node dist/cli.js login --help
```

If the local build is missing or outdated, build this checkout using the repository's pinned pnpm version:

```bash
pnpm install --frozen-lockfile
pnpm build
```

Use the same profile for sign-in, listing, and model requests. If the profile is selected through `MINIMAX_DATA_DIR`, keep its value the same in each terminal. Keep an existing primary login for the correct region. To sign in to a new primary account, run:

```bash
node dist/cli.js login --region global --no-browser
```

Use `cn` for a MiniMax China account and `global` for a MiniMax Global account. The examples below use Global. Open the printed authorization link, approve the primary account, and wait for confirmation in the terminal.

## 2. Prepare and authorize the backups

Create a UTF-8 `accounts.txt` with one unique local label per line:

```text
backup-001
backup-002
backup-003
```

Use 1–64 lowercase Latin letters, digits, or hyphens per label. Start with a letter or digit and reserve `primary` for the main login. Blank lines are allowed. Add only labels to the file. OAuth codes and tokens belong in the provider's authorization flow and the CLI's credential store.

To generate 500 labels in a new `accounts.txt`, run this in Bash:

```bash
(set -o noclobber; printf 'backup-%03d\n' {1..500} > accounts.txt)
```

Pass the file you prepared to the CLI:

```bash
node dist/cli.js login --region global --accounts-file accounts.txt --no-browser
```

1. Read the label next to `[current/total]` in the terminal.
2. Open the printed `Open:` link in a browser session signed in to the MiniMax account for that label. Check the signed-in identity before approving and enter the printed `Code:` if the page requests it.
3. Wait for the next progress line. Complete each approval in file order.
4. If the command stops or you press Ctrl+C, rerun it with the same file, region, and profile. The CLI reuses completed authorizations and prompts when a new approval is needed.

## 3. Check and use the pool

```bash
node dist/cli.js accounts --region global
```

The list shows backup labels and their OAuth sign-in states. An `authenticated` entry confirms a usable local sign-in at the time of the check. The model endpoint determines whether the account has quota available.

Select MiniMax Token Plan in `/provider` or run the following command if you want to switch the saved MiniMax credential source:

```bash
node dist/cli.js provider use token-plan
```

To smoke-test a managed model request, run:

```bash
node dist/cli.js exec "Reply with OK." --model minimax/MiniMax-M3 --timeout 90s --max-steps 1
```

- The primary account has first priority. The CLI tries available backups in alphabetical order of their labels.
- When MiniMax rejects a request for exhausted credits or quota before the response is emitted, the CLI retries the same request with the next available backup.
- Exhausted accounts are skipped until the reported reset time or the local cooldown. The profile keeps these times for subsequent CLI processes.
- A response with output already emitted stays tied to that attempt. If every account is exhausted, wait for a reset or authorize another available backup.
- The primary login remains required and supplies the identity for account settings. Backup failover applies to managed MiniMax Token Plan requests.

To check the 500-account failover behavior with synthetic responses from this checkout, run:

```bash
pnpm exec vitest run --config vitest.oss.config.mjs \
  packages/local-runtime-v2/src/service/model-system/resolution/local-model-resolver.test.ts \
  -t 'rotates through hundreds of backups'
```

## 4. Register accounts from mailboxes

The CLI requests a MiniMax verification code, reads it over IMAP or through the Firstmail webmail panel, verifies the address, and stores the account as a backup named after the address. The automated flow requires MiniMax to accept the code request without a human verification challenge. If the account service returns captcha error `1200063`, the command reports the failure and continues. Complete registration for that address in the official MiniMax browser flow, then authorize it with `node dist/cli.js login --region global --account <name>`.

```json
[
  { "email": "first@example.com", "password": "the mailbox password", "source": "imap" },
  { "email": "second@example.com", "password": "the Firstmail mailbox password", "source": "webmail" }
]
```

```bash
node dist/cli.js register --mailboxes mailboxes.json --region global
```

With `"source": "imap"`, the host defaults to `imap.` plus the address domain and the port to `993`; set `host`, `port`, `username`, `password`, `secure`, and `mailbox` on a mailbox when the provider differs. An explicit `host` also selects IMAP when `source` is omitted. A provider with a private certificate authority can use `ca`.

With `"source": "webmail"`, or when both `source` and `host` are absent, the reader uses the Firstmail panel at `https://firstmail.ltd`. It does not discover a panel from the email domain. `origin` selects a compatible HTTP or HTTPS panel origin without credentials, a path, query, or fragment. Use HTTPS for remote panels. Redirects must stay within the configured origin; HTTP failures and invalid API responses are reported as errors.

`--password` sets the same password on each new account, and `--limit` stops after a number of mailboxes. A mailbox that fails is reported and the run continues.

Keep the mailbox file out of the repository: it holds passwords.

## 5. Add, remove, or reauthorize one backup

```bash
node dist/cli.js login --region global --account backup-501 --no-browser
node dist/cli.js logout --region global --account backup-017
```

Remove a retired label from the batch file to keep it out of future batch sign-ins. To authorize a different MiniMax account under an existing label, sign out that backup first, then sign in again with `--account` using the intended browser account.

If the list is empty, check the selected profile and region. If the CLI reports an invalid or duplicate name, fix that line and run the batch again. If a backup requires a new sign-in, rerun the batch or reauthorize that label individually.
