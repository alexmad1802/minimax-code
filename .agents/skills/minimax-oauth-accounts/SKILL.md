---
name: minimax-oauth-accounts
description: Manage the MiniMax Token Plan OAuth pool in MiniMax Code, including automatic labels, resumable authorization, usage, rotation, provisioning providers, and exhausted credits.
displayNames:
  ru: Пул OAuth-аккаунтов MiniMax
descriptions:
  ru: Добавление OAuth-аккаунтов, возобновление входа, учёт расхода и ротация аккаунтов MiniMax Token Plan.
---

# MiniMax Token Plan OAuth accounts

Answer in the user's language. Explain the steps using the user's MiniMax region and existing data profile. Run informational checks when helpful. Leave browser approval to the user and make account or provider changes only when requested.

## 1. Check the CLI and primary sign-in

From the repository root, confirm that the built CLI offers account management.

```bash
node dist/cli.js accounts --help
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

Use automatic labels with a target count.

```bash
node dist/cli.js accounts add --count 3 --region global --no-browser
```

For explicit labels, create a UTF-8 `accounts.txt` with one unique local label per line.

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

Pass the file to the CLI.

```bash
node dist/cli.js accounts add --labels-from accounts.txt --region global --no-browser
```

1. Read the account label above each authorization link. The CLI can show up to four prompts at a time.
2. Open the link in a browser profile signed in to the MiniMax account for that label. Check the identity and enter the printed code if the page requests it.
3. If the command stops or you press Ctrl+C, rerun it with the same count or label file, region and profile. The CLI reuses completed authorizations. Increase the count to add more automatic labels.

Existing scripts can continue to use `mcode login --accounts-file accounts.txt` for sequential approval.

## 3. Check and use the pool

```bash
node dist/cli.js accounts --region global
node dist/cli.js accounts usage --window 24h --region global --json
```

The list shows each account's sign-in state, requests, tokens, share of pool usage, cooldown reset and last use. The TUI `/status` shows the account count, rolling 24-hour totals and next reset. The model endpoint determines whether the account has quota available.

Select MiniMax Token Plan in `/provider` or run the following command if you want to switch the saved MiniMax credential source:

```bash
node dist/cli.js provider use token-plan
```

To smoke-test a managed model request, run:

```bash
node dist/cli.js exec "Reply with OK." --model minimax/MiniMax-M3 --timeout 90s --max-steps 1
```

- The default `even` policy includes primary in rotation. It skips the most recently used account when another is available, then chooses by lowest token use, oldest last use and alphabetical account ID.
- Set `minimaxOAuthPool.policy: primary-first` in the profile's `config.yaml` to restore primary priority and alphabetical backup order. `least-used` allows consecutive requests on the least-used account.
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

## 4. Add, remove, or reauthorize one backup

```bash
node dist/cli.js login --region global --account backup-501 --no-browser
node dist/cli.js logout --region global --account backup-017
```

Remove a retired label from the batch file to keep it out of future batch sign-ins. To authorize a different MiniMax account under an existing label, sign out that backup first, then sign in again with `--account` using the intended browser account.

If the list is empty, check the selected profile and region. If the CLI reports an invalid or duplicate name, fix that line and run the batch again. If a backup requires a new sign-in, rerun the batch or reauthorize that label individually.

## 5. Use a configured provider

Put a trusted local module under `minimaxOAuthPool.provisioningProviders` in the profile's `config.yaml`, with the provider ID as the key and its path as the value. The module default-exports an object with an async `provision` method that returns a ready MiniMax OAuth grant or requests the CLI device flow.

```bash
node dist/cli.js accounts provision --provider company --count 3 --region global --dry-run --json
node dist/cli.js accounts provision --provider company --count 3 --region global --json
```

Use `--profile <name>` or `--data-dir <path>` to target the intended data profile. Preview with `--dry-run` and use `--json` for structured output. See [the pool guide](../../../docs/minimax-oauth-pool.md) for the provider interface and migration details.

## Краткая инструкция на русском

Сначала войдите в основной MiniMax Token Plan через `mcode login --region global --no-browser`. Укажите `cn` для Китая или `global` для глобального аккаунта. Используйте один профиль для входа, команд пула и запросов к модели.

- `mcode accounts add --count 3 --region global --no-browser` выделит labels и покажет до четырёх ссылок для авторизации одновременно. Для каждого label откройте ссылку в браузере под нужным аккаунтом MiniMax. После Ctrl+C повторите команду с тем же количеством, чтобы продолжить. Увеличьте количество для добавления новых labels.
- `mcode accounts add --labels-from accounts.txt --region global` использует готовые labels из файла. Введите один label на строку. Удалите label из файла и выполните `mcode logout --account <label> --region global`, чтобы убрать его из пула.
- `mcode accounts --region global` показывает состояние, запросы, токены, долю расхода, время сброса и последний запрос по аккаунтам. `mcode accounts usage --window 24h --region global --json` выдаёт сводку. В TUI используйте `/status`.
- По умолчанию политика `even` включает основной аккаунт в ротацию и распределяет запросы по расходу токенов. Исчерпанный аккаунт пропускается до сброса. Если ответ уже начал выводиться, он остаётся на исходном аккаунте. Чтобы вернуть прежний порядок, задайте `minimaxOAuthPool.policy: primary-first` в `config.yaml`. Режим `least-used` разрешает последовательные запросы на одном аккаунте с минимальным расходом.
- Добавьте путь к доверенному локальному модулю в `minimaxOAuthPool.provisioningProviders` под выбранным ID. Выполните `mcode accounts provision --provider <id> --count 3 --region global`. Модуль должен экспортировать объект с методом `provision` по умолчанию. Для предварительного просмотра добавьте `--dry-run`. [Интерфейс провайдера и конфигурация](../../../docs/minimax-oauth-pool.md)
