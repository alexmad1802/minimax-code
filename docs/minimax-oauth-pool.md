# MiniMax OAuth account pool

Sign in to a primary MiniMax Token Plan account first. Run the examples with the region of your account and the data profile you use for model requests.

```sh
mcode login --region global --no-browser
mcode accounts add --count 3 --region global --no-browser
mcode accounts --region global
mcode accounts usage --window 24h --region global --json
```

`accounts add` reserves local labels such as `auto-001` and runs at most four device authorizations at a time. Each device prompt identifies its label. Open its link in a browser profile signed in to the intended MiniMax account and approve it. Use a distinct MiniMax account for each label. The CLI saves each approved login as it completes.

`--count` is the target number of automatically labeled backups for the provider in this profile and region. Rerun the same command after an interruption or to finish failed approvals. Increase the count to reserve more labels. For explicit labels, use `mcode accounts add --labels-from accounts.txt` with one unique label per line. Labels are 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit. The name `primary` is reserved.

All `accounts` commands accept `--region cn|global`, `--data-dir <path>`, `--profile <name>`, `--dry-run` and `--json`. Set `MINIMAX_DATA_DIR` to use the same relocated profile for model requests and sign-in. When both profile flags are supplied, `--data-dir` selects the exact directory. Use `--dry-run` with a provisioning command to preview labels without authorizing or saving reservations. Device prompts and progress go to stderr, so stdout can be parsed independently with `--json`.

The list includes primary and the backups with local sign-in state. The pool share is each account's fraction of the displayed token total. `accounts usage` reports requests, input, output and total tokens over the last 24 hours by default. Windows such as `30m`, `12h` and `7d` are supported. The TUI `/status` shows account count, 24-hour usage and the next known reset. Use `mcode logout --account <label>` in the same profile and region to remove a backup's sign-in and local usage.

## Selection policy and upgrade

The default for existing and new profiles is `even`. It chooses the available account with the lowest rolling token total, skipping the most recently used account when another is available. Ties go to the account used longest ago, then alphabetical account ID. The primary shares the rotation. `least-used` uses the same ranking and allows consecutive requests on the same account. `primary-first` tries primary first and then backups in alphabetical order.

Add this to the profile's `config.yaml` to restore primary-first selection.

```yaml
minimaxOAuthPool:
  policy: primary-first
```

Quota and credit errors put the account into cooldown until the reset reported by MiniMax or the CLI's fallback cooldown. Before any output reaches the caller, the CLI retries with another available account. A reply that has begun stays with its account. When every usable account is resting, wait for a reset or add an account.

Runtime logs report the selection reason and account slot without recording the label or credentials. Slot 0 is primary. Backup slots follow label order in that runtime's pool snapshot.

Usage starts accumulating after upgrade. The versioned `account-usage.json` stores timestamped request and token counts for up to seven days. Reads count each event within the requested rolling window. A successful response contributes one request and its provider-reported tokens. A quota or credit rejection contributes one request. These are counts observed by the CLI. MiniMax determines the remaining allowance, including activity from other clients.

## Configure a provisioning provider

Register a trusted local JavaScript module in the profile's `config.yaml`. Relative module paths resolve from that profile's data directory. The reserved `manual` provider runs the built-in device flow.

```yaml
minimaxOAuthPool:
  provisioningProviders:
    company: ./company-minimax-provider.mjs
```

The module default-exports an object implementing `AccountProvisioningProvider`. Its asynchronous `provision({ label, dataDir, region, buildEnv, signal })` method is called only when the label needs authorization. Return `{ kind: 'device-authorization' }` to start the CLI device flow or `{ kind: 'credential', grant }` with a ready MiniMax OAuth `OAuthTokenGrant`. The latter uses the same credential store and validation as device login, and subsequent refresh uses MiniMax OAuth. The module runs in the CLI process. Honor the supplied abort signal and use the label as the idempotency key for any provider-side work.

```sh
mcode accounts provision --provider company --count 3 --region global --dry-run --json
mcode accounts provision --provider company --count 3 --region global --json
```

The registered provider ID, profile, region and label identify work across retries. The CLI retries temporary OAuth server errors, rate limits and authorization request timeouts with exponential backoff.
