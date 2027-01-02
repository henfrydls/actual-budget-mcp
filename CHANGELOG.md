# Changelog

## 0.15.0

Scheduled payments can now be created, changed and finished, transactions can
be linked to them, and two payees can be merged into one.

It also brings the fixes of a full review of the code. Some calls that used to
go through are now refused: see the next section before you update.

### What behaves differently

- `create_transfer` stops when that amount already left the source account
  within a day, as an imported payment does. It used to take it out twice.
  `allow_duplicate` still goes ahead.
- `create_transfer` refuses zero and negative amounts. A negative one was
  recorded as if it were positive.
- `update_budget_amount` refuses a category with no budgeted figure, which is
  income outside a tracking budget. It said it had changed it, and had not.
- `create_split_transaction` refuses one of your accounts as the payee. Use
  `create_transfer`.
- `delete_category` and `delete_category_group` refuse a `transfer_to` that is
  deleted in the same call. The transactions ended up with no category.
- A day that does not exist, such as `2026-02-31`, is an error. So are `limit`
  or `months` below 1 or with decimals, a start date after the end date, and a
  group name that `budget_vs_actual` does not find.
- A server address without `http://` or `https://`, such as `localhost:5006`,
  is refused at startup.
- Averages in `category_trends`, `monthly_summary` and `get_category_balance`
  leave out the month in progress. The last two also leave out the empty months
  before your first activity. The reply says so, and the figures can be others.

### Create and change scheduled payments (#297, #357)

`save_schedule` is a new tool. Without `schedule` it creates one, and with the
name or id of an existing one it changes it. `finished: true` ends it, for a
subscription you cancelled, and `finished: false` starts it again.

- The first call saves nothing. It says whether this is a new schedule or a
  change, and shows the next dates. Nothing is saved until `confirm: true`.
- If an active schedule has the same payee and account, the preview names it,
  so that a change does not end up as a second schedule.
- New schedules wait to be approved. One that posts by itself keeps doing it,
  and the preview says which transactions Actual is about to create.
- Renaming one that a budget template uses by name breaks that template, and
  the preview names its category.

Deleting a schedule, taking off its payee or its account, and days such as the
last Friday of the month are still done in Actual. The `chat` toolset does not
include this tool.

### Link transactions to a schedule (#297, #356)

`update_transaction` takes `schedule`, the name or id of a schedule, or `null`
to unlink. With `transaction_ids` it links a list, after a preview. Nothing else
on the transaction changes.

If the date of the schedule has already passed, Actual then counts it as paid:
it moves a repeating one to its next date and finishes one that happens once.
Unlinking does not undo that.

`get_schedules` shows the id of each schedule.

### Merge payees (#149, #359)

`delete_payee` takes `merge_into`, the payee that stays. It gets the
transactions, rules and schedules of the one that goes away.

- The first call changes nothing and says how much moves. Merging needs
  `confirm: true` and `confirm_name`, and it cannot be undone.
- The preview names the rules that would contradict each other, and the saved
  filters, reports and dashboard widgets that would find something else. Actual
  does not update those.
- The payee of an account is refused, on either side.

### Days that a month does not have

Actual 27.1, which this server uses since 0.14.1, changed the dates of some
schedules. One on the 29th, 30th or 31st now falls on the last day of the
months that do not have that day, and a yearly one on 29 February falls on the
28th in the other years. Actual apps older than 27.1 skip those months and
years, so they can show other dates for the same schedule.

### Other fixes

Figures:

- `spending_by_category` and `get_transactions` add up everything that matches,
  and not only the rows that fit in `limit`.
- With only an `end_date` in an earlier month, both start on the first of that
  month. They found nothing before.
- `balance_history` is right when its `end_date` is after today.
- `spending_projection` says `OVER` for a category past its budget. It said
  `Paid`.
- Income filed in a spending group counts as income in `monthly_summary` and
  `get_budget_month`.

Writing:

- When something fails after a change was saved or sent, the reply says so, and
  the change is not made twice by trying again.
- Deleting one side of a transfer names the row in the other account, which
  Actual deletes too.
- The previews of a category and a payee count the parts of splits.
- `get_rules` marks the rules that write a date that does not exist. Some of
  them stop a whole import.
- A blank name no longer picks the only account, category or payee there is.

Several budgets:

- With `ACTUAL_BUDGET_IDS` in the `.env` of a clone, the server kept starting
  processes and never answered.
- `ACTUAL_BUDGET_WORKERS` is never exceeded, and a large budget has more than a
  minute to open the first time.
- `NODE_USE_ENV_PROXY` and `NODE_TLS_REJECT_UNAUTHORIZED` reach every budget.
- `--verify` checks every budget in the list.

Startup and containers:

- Two containers on one volume no longer write to the same budget cache. If a
  container is killed and comes back within a minute, it uses another folder
  that time and downloads the budget again.
- Spaces around the server address and the Sync ID are ignored.
- `repair_sync` works with an IPv6 address.

### Thanks

@passabilities asked for creating, editing and linking schedules (#297).

## 0.14.2

A security fix. Update if you use this server with a client that starts it in
the folder you have open, as Claude Code does.

### The `.env` of the open folder is no longer read

The server read the `.env` of the folder it was started in. In a client like
that, this is the `.env` of whatever project you open, and a hostile one could
set any variable you had not set yourself. It could:

- run code from that project, with your Actual password within its reach. This
  needs a server set up for several budgets, or somebody who knows your Sync ID
- turn on the HTTP mode, with write access and a token of their choosing
- turn off the check of HTTPS certificates

Now it only reads the `.env` in the folder of the server itself, which is where
the instructions for running from source put it.

### What to change

Nothing, if your settings are in the configuration of your MCP client, in the
desktop extension, or in the environment of a container.

If you kept them in a `.env` in the folder you start the server from, they are
no longer read, and that includes `--verify`. Move them to the configuration of
your client, or to the environment. When that file has settings that start with
`ACTUAL_`, the server says in its log that it did not read it. A clone of this
repository with its `.env` inside works as before.

## 0.14.1

Support for Actual 27.1, an image for arm64, and a connection test that uses
the same credential as the server.

### Before you generate a new encryption key

This only affects budgets with end-to-end encryption. Update this server to
0.14.1 **before** you generate a key with Actual 27.1 or newer. Those keys are
stronger, and 0.14.0 and older cannot open a budget that uses one: they answer
"Unable to decrypt file with this password", although the password is right.

A budget whose key you do not change keeps opening as before. Actual says that
27.2 will start asking for a new key.

A new key also gives the budget a new Sync ID, so update `ACTUAL_BUDGET_ID`
after generating it.

### Actual 27.1

- The Actual library is now 27.1.0. Reading and writing were tested against
  Actual servers 27.1.0 and 26.12.0.
- With `ACTUAL_OPENID_ENFORCE` on, a 27.1 server refuses the password. The
  reply now says so, and that an API key in `ACTUAL_SESSION_TOKEN` is what
  works there.
- Rules can match on `account_group`, the account groups of Actual. A rule on
  one is listed with the name of the group.
- The warning about a server older than this library no longer says that older
  apps stop opening the budget. That depends on the version, and 27.1 does not
  cause it.
- `set_category_carryover` now checks the last month of the budget too, which
  older versions of Actual did not let it read.

### Also in this version

- The Docker image is published for `linux/arm64` next to `linux/amd64`, under
  the same tags (#332).
- `npm run test:connection` connects the way the server does, so it also works
  with a session token or an API key, and it prints which variable it used. It
  only read `ACTUAL_PASSWORD` before (#349).
- `delete_payee` refuses the payee that stands for one of your accounts.
  Actual does not delete it, and the reply used to say that it was deleted
  (#358).
- The README says when the official Actual CLI is the better choice (#352).

## 0.14.0

One call can now make the same change to up to 100 transactions, or apply your
saved rules to transactions already in the budget. Rules can be edited without
deleting them, an Actual API key works as the credential, and several changes
that were reported as done and were not are now refused.

### Edit many transactions at once (#298, #340)

`update_transaction` takes `transaction_ids`, a list, and gives all of them
the same payee, category, notes or cleared. The first call shows each
transaction, what it has now and what it would have. Nothing is written until
the call is repeated with `confirm: true`.

If one of them cannot take the change, none is written and the reply says
which and why. If the write itself fails half way, the reply lists which ones
have the change and which do not. The amount and the date cannot be changed in
a list, and neither can the payee of a transfer.

With a single `transaction_id` there is still no preview.

### Apply rules to transactions you already have (#301, #347)

Actual runs rules on new transactions. `update_transaction` can now run them on
old ones: `apply_rules` takes the id of a rule, or `all`, and the transactions
are chosen by id, by account or by dates.

- The first call is a preview, and it says how many categories, payees and
  notes would be replaced. It ends with a code that `confirm: true` has to
  repeat. If the transactions or the result changed in between, nothing is
  written and a new preview comes back.
- It writes the payee, category, notes and cleared, and nothing else.
- Splits, transfers, reconciled transactions and those of a schedule are left
  as they are, and the reply lists them.
- Rules that do something else, such as setting the amount or adding text to
  the notes, are not applied. The reply says why.
- With more than 100 transactions to change, it asks you to choose fewer.

### Change a rule without deleting it (#225, #345)

`update_rule` is a new tool. It takes the id of a rule and only the parts that
change, and the rule keeps its id and its stage. It works on rules with one
condition and one action, and not on the rule of a schedule. The `chat`
toolset does not include it.

### Actual API keys (#325, #348)

`ACTUAL_SESSION_TOKEN` also takes an API key, which Actual 26.12 and newer can
create for the budgets you choose. The README says how to create one and what
bank sync needs. Passwords and session tokens work as before.

Actual has a known problem with keys (actualbudget/actual#10062): when a budget
is opened seven days or more after it was last uploaded or downloaded in full,
the key's session is dropped and syncing stops. When that happens, this server
signs in again with the same key by itself. This was tested by changing the
date in the local copy, not by waiting a week.

A key that is refused, has no access to the budget or was put in
`ACTUAL_PASSWORD` gets a message of its own.

### Changes that Actual does not make are refused

These were reported as done, or did something other than what was asked. Each
one now says why and writes nothing:

- Setting a category on the parent of a split, or on a transfer between two
  accounts on the same side of the budget (#336, #339).
- Renaming the payee that belongs to an account. `update_account` is what
  renames it (#337, #339).
- A transfer from an account to itself (#338, #339).
- `update_transaction` with the name of one of your accounts as the payee, when
  no other payee has that name. It created a second payee with that name and
  linked nothing. The reply gives the id that does make the transfer (#341,
  #343). When an ordinary payee has the same name, that one is used as before,
  and the reply now says that it is not a transfer and gives the id that makes
  one (#351).
- `cleared: false` on a reconciled transaction, and a change of `cleared` on
  one part of a split (#342, #343).

These replies are marked `isError`. If one field of the call is refused, the
others in it are not saved either.

### Credentials in what the server prints (#348)

When a sign-in is answered with status 200 and an error, the Actual library
prints the whole request, password included. That went to the server's log, and
to the terminal with `--verify` and `npm run test:connection`. It was
reproduced with a fake server and has not been seen from a real one, and it was
not new in this version.

The configured password, session token and encryption password are now taken
out of what is printed, as long as they have at least 4 characters. API keys
are also taken out of error messages.

### What a client can notice

- There are 45 tools, one more than before. `tools/list` is 42.4 KiB, up from
  38.8. The `chat` toolset still has 18 tools and is 18.9 KiB, up from 17.4.
- `transaction_id` is no longer marked as required in `update_transaction`,
  because a list can take its place. Sending neither is refused.
- Eight tool descriptions say more about what the tool does with repeated
  names, transfers and missing categories (#334, #335).

### Thanks

@passabilities asked for editing many transactions at once (#298) and running rules on existing ones (#301).

## 0.13.0

The server moves to version 2 of the MCP SDK and speaks protocol revision
2026-07-28 as well as the earlier ones. A client that opens with `initialize`
keeps working as before. 0.12.2 is the last version on SDK 1.x.

### Both protocols, from the same server (#324, #330)

Revision 2026-07-28 has no `initialize` and no sessions. A client that speaks
it is now served over stdio and over HTTP, with the same tools, the same two
paths and the same tokens. There is nothing to configure: the client's first
message, or each request over HTTP, says which protocol it is.

What a client can notice:

- An invalid row is named `transactions.0.amount`, where it was
  `transactions[0].amount`.
- Calling a tool that does not exist is a protocol error (-32602), where it
  was a reply with `isError`.
- `$schema` in the tool schemas is JSON Schema 2020-12, where it was
  draft-07, and tools no longer carry `execution`. The tools, their order,
  descriptions and arguments are the same.
- The server no longer announces that its lists can change (`listChanged`),
  because they never do. A subscription is answered and ended at once.
- Over stdio, a wrong server URL, password or budget id is reported when a
  client connects, not when the process starts. `--verify` is unchanged.
- The Desktop Extension is 1 MB larger.

### No session left behind by a client that only asks (#330)

A client that speaks both protocols can start a process only to ask which
ones the server knows, and then kill it. Over stdio, that process had already
started to download the budget, and killing it half way left a session on the
Actual server each time. The budget is now opened when the client starts
using the server.

### A reply too large, with several budgets (#322, #330)

With several budgets configured, a reply over 32 MB could be reported as
"Connection closed". It now always says to ask for less with a lower `limit`.

### README (#326, #329, #331)

- The first screen says what was already there: the container image, several
  budgets, stdio or HTTP with a read token and a write token, read-only mode,
  and 44 tools or a set of 18.
- The comparison with other servers was wrong in places. It now comes from
  reading the source of four of them, names their versions, and lists what
  some have and this one does not yet.

### Development

- The publish wait test has 30 seconds instead of 5, which a busy machine
  could run out of (#321, #330).

## 0.12.2

Fixes from daily use: both sides of a transfer are marked cleared, a category
can be removed, and a delete preview is no longer an error. Two additions to
what the read tools show, the text the bank sent and the balance it reported.

### Transfers are cleared on both sides (#304, #316)

Actual writes the matching row of a transfer uncleared, whatever the first
row says, so a card payment left the card side to be cleared by hand.

`create_transfer` takes `cleared`, which applies to both sides and defaults
to true. The source side was already marked cleared, so what changes by
default is the receiving side. A transfer row in `create_transactions`, and a
`create_transaction` whose payee is one of your accounts, mark the matching
row the same as their own; those are still uncleared unless you say
otherwise. `create_transfer` and `create_transactions` say how each side
ended up, and `create_transaction` does when `cleared` was asked for or a
rule set it.

If one of your rules gives the receiving row a note of its own, that side
stays uncleared and the reply says so. Marking it would make Actual copy its
note over the one you wrote.

### A category can be removed (#305, #317)

`update_transaction` accepts `category: null` and leaves the transaction
uncategorized. It refuses on a split transaction, whose categories are on its
parts, and on a transfer between two accounts on the same side of the budget,
which has none.

### A delete preview is an ordinary result (#306, #315)

The six delete tools marked their own preview with `isError`, so a client
read the first step of a deletion as a failed call. Now `isError` is for a
delete that could not be done: nothing has that id or name, `confirm_name`
does not match, or Actual refuses to delete the rule. What it takes to delete
something has not changed.

### What `get_transactions` shows (#302, #307, #318)

- The first column is called `transaction_id` instead of "ID". That is the
  argument `update_transaction`, `recategorize_transaction` and
  `delete_transaction` take, and clients were sending `id`. Anything that
  looks for the old header by name needs the new one.
- A new last column, `imported_payee`, has the payee text the bank or the
  import sent, which is what a rule condition on `imported_payee` matches.

### The balance the bank reported (#299, #320)

`list_accounts` shows, under an account linked to a bank, the last balance
its sync provider reported and the date it last synced. It is not a live
balance. There is none until the second sync after linking, and GoCardless
does not send one, so those accounts show no line.

### Development

- vite to 8.4.5, for a critical advisory (GHSA-p4f5-76q4-ffq7) in the test
  tooling (#314). It is not part of the published package.
- A pool test that failed on busy machines waits for its worker to start
  (#319).

## 0.12.1

Actual 26.12, a bank sync that keeps going past an account that fails, an
update that no longer says "updated" for a transaction that is not there, and
three dependency advisories.

### Actual 26.12, and budgets in a currency without decimals (#295, #311)

`@actual-app/api` moved from 26.11 to ^26.12.0.

Actual 26.12 stores every amount with two implied decimals in every currency
(actualbudget/actual#9313): ¥1,500 is stored as 150000, the same way
$1,500.00 is, and the currency's decimal count only decides how many digits
are shown. This release does the same. Until 0.12.0 this server converted
with the currency's own count (#141), so against 26.12 a budget in IRR, JPY
or KRW got every amount it wrote a hundred times too small: asked to move
¥100, it moved what the app shows as ¥1.

Replies show a yen without decimals, and with two when the stored amount has
a fraction, as the app does. `create_rule` takes up to two decimals in every
currency, because that is what is stored now.

**Budgets in a currency without decimals (IRR, JPY, KRW).** Actual migrates
nothing, and neither does this release: amounts that 0.12.0 or earlier wrote
in these currencies (transactions, budget cells, rules, schedules) will show
a hundred times smaller in Actual 26.12 and need to be entered again. Using
0.12.1 with an Actual app or server still on 26.11 in one of these
currencies shows amounts a hundred times off, so update Actual to 26.12 at
the same time as this server. Currencies with two decimals are not affected.

### A bank sync that keeps going (#300, #310)

`run_bank_sync` with no account stopped at the first account that failed:
the engine went on through the others, but then reported only the first
error, as one generic sentence, and dropped what the rest had brought in.

It now syncs every linked account the way the app does (SimpleFIN accounts
in one batch, the others one at a time, so no account is asked more often)
and answers with one line per account: what came in, or why it failed, with
the provider's category and code when the provider gave them. Below that is
the list of new transactions from 0.11.1 (#221). The reply is an error only
when every account failed. A single account goes through the same path, so
its failure also says what the provider answered.

### An update to a transaction that is not there (#296, #309)

`update_transaction` and `recategorize_transaction` answered "updated" for
an id that matched no transaction, and nothing changed. They now say that
no transaction has that id. A new payee named in such an update is no
longer created on the way to the refusal. Split parents, the parts of a
split, rows on closed accounts and rows dated after today still update as
before.

### Security (#308)

- cross-spawn to 7.1.2: one critical advisory (GHSA-ghv9-86vm-4v8m) and two
  high ones (GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f), command and argument
  injection on Windows. It comes in through `@modelcontextprotocol/sdk`, so
  0.12.0 carried it too.
- hono to 4.13.27 and @hono/node-server to 2.1.13, for seven moderate and
  low advisories.

The Docker image and the `.mcpb` bundle are built from the lockfile and
carry the fixed versions. An install through npm or npx does not read this
project's lockfile: a fresh one already resolves to fixed versions, but one
that npm has cached keeps the old ones until the cache is refreshed.

## 0.12.0

One server for more than one budget, a way to run it over HTTP for more than
one client, and a server address that can no longer carry a password into a
log.

### Over HTTP (#228, #274)

Setting `ACTUAL_HTTP_PORT` serves MCP over HTTP instead of stdio, for a
server you run yourself and point clients at rather than one each client
starts.

Two paths and two credentials, which is the whole design: `/mcp` reads and
`/mcp-write` writes, each with its own token of at least 32 characters, and
without a write token there is no write path at all. The read path does not
register a write tool, so a call for one dies in the front end rather than
being refused somewhere deeper.

It binds to loopback unless told otherwise. Off loopback it wants
`ACTUAL_HTTP_ALLOW_REMOTE` as well, so that is a decision somebody made, and
`ACTUAL_HTTP_ALLOWED_HOSTS`, the host names it should answer to, without
which a page in a browser can reach it through any name that resolves there.
Nothing here terminates TLS: put something in front of it that does.

Routing is case sensitive and strict about trailing slashes, so a path that
differs from `/mcp` or `/mcp-write` by its case or a final slash is refused
like any unknown one.

ChatGPT's connectors are not reachable this way yet: they want OAuth, which
this does not have (#273).

### More than one budget (#229)

`ACTUAL_BUDGET_IDS` lists every budget one server serves, comma separated.
Every tool then takes an optional `budget_id`, and `list_budgets` says which
budgets there are, with the name each one's own process read out of the
file, `[open]` while it is open and `(closed)` once it has been let go. A
budget nobody has opened yet is listed by its id alone, because the name is
inside the file.

The Actual library opens one budget per process, so each budget is opened in
a child process and every call is routed to the one that holds it. Three
stay open at once by default, a fourth closes the one that went longest
without a call, and a budget with nothing to do for fifteen minutes closes
on its own. The first call for a budget waits while it opens, and if that
takes longer than forty-five seconds it is told so rather than left hanging
past its own timeout; for a write, the answer says that nothing was sent, so
asking again cannot write twice. A write whose process dies mid-call is
never repeated by this server: the answer says what cannot be ruled out, in
the words the engine's own failures use.

Each budget gets its own directory under `ACTUAL_DATA_DIR`, and
`ACTUAL_ENCRYPTION_PASSWORDS` maps sync id to password when more than one of
them is encrypted. Each process is given its own password and never the map.

The resources (`actual://accounts` and the other two) are not offered when
there is more than one budget. A URI has nowhere to say which budget it is
about, and answering from the default one would contradict the tools.

With one budget none of this exists: no child process, no extra tool and no
extra parameter. What a client is sent was compared with 0.11.1 in every
toolset and mode: the capabilities and the instructions are identical, and
the tool list is the same forty-four tools with the same schemas, apart from
the two details below that zod 4 writes differently.

### What the two versions say to each other (#229)

Opening a budget runs any migration the library has and the file does not,
and the next sync uploads the result. The server already said so when it
found an Actual server older than its library. It now says it in both
directions, since a server ahead of the library holds a budget that may
carry migrations this one does not have, and it says it where somebody will
read it: on stderr at startup, and in the answer `list_budgets` gives, which
is the only place a deployment with workers can be told anything.

It says it and opens the budget anyway. Actual's minor is the month, so a
server that updates itself is a minor ahead of this one from the day Actual
releases until the day this server follows, and refusing to open on that
would leave every deployment without a budget for those days, by default,
every month.

### A password in the server address (#275, #276)

`ACTUAL_SERVER_URL` written as `https://user:password@host` never worked:
Node's own fetch rejects a URL with credentials in it. What it did was put
the password in every log line and every error that quoted the address.

The server now refuses to start with credentials in that address and says
what to do instead, and what it prints or answers has them taken out of it
wherever an address still reaches a message.

### zod 4 (#280, #286)

The schemas moved from zod 3 to zod 4. Every tool keeps its arguments, its
types and its line saying it takes no others, and the two tool lists were
compared field by field to be sure of it. Two things are written
differently, and both are visible to a client that looks:

- An integer with a lower bound now also carries `maximum: 9007199254740991`,
  which is the largest whole number JavaScript counts to. `get_rules` is the
  one tool with such arguments.
- `create_rule`'s `condition_value` accepted a value or a list of the same
  value, and zod 3 wrote the list's item type as a `$ref` pointing back into
  the schema by position. zod 4 writes the type out, which is the same thing
  said in a way a client does not have to resolve.

The order of the keys inside each schema also changed, so a client that
hashes the tool list sees a different hash even where nothing moved.

What a client sends is checked the same way, and answered in different
words: zod 4 says `Invalid input: expected string, received undefined` where
zod 3 said `Required`, and `Too small: expected number to be >0` where it
said `Number must be greater than 0`.

The advisory the tree carried for zod 3 went with the migration, so nothing
is excepted now: the allowlist is empty and the production audit in CI has
no exception either.

### A category group with nothing in it (#283, #284)

A group with no categories was skipped in silence, by the tool and by the
resource alike: a group created a moment earlier was not in the reply at
all, so there was no way to read its id back.

It is listed now, marked `[empty]`, and `[hidden]  [empty]` when it is both.
Empty means no categories at all, not "none that this reply shows": a group
whose categories are all hidden has categories, and calling it empty would
send someone to delete it.

### Documentation (#285, #290)

The README has a section on running it over HTTP, and the one about serving
several budgets now covers the deployment rather than only the idea: what a
caller meets while a budget is opening, what `list_budgets` says, what a
worker inherits from the machine it runs on, and a Docker Compose file and a
Kubernetes Deployment.

The variables in those two were started against a real server before they
were written down, which is how the first version of them was caught: it
listed the host names to answer to with their ports, the way a `Host` header
arrives, and the check compares the name without the port, so every request
came back `403` and the failure read like a broken token.

## 0.11.1

What a bank sync brought in, what the schedules look like, and four replies
that were true and read as something else.

### What a bank sync brought in (#221)

`run_bank_sync` answered that the sync had run, which is the one thing the
caller already knew. Whether anything came in, and what, took another call.

From Actual 26.11 the engine says what it added and matched, so the reply says
it too: how many new transactions, how many matched to rows already there, and
the new ones listed newest first with their payee, amount and account.

When no accounts are linked to a bank provider the reply says so before
calling the engine, and when a single account is asked for and is not linked
the reply says that rather than running a sync that has nothing to sync. The
count is the linked accounts, not the open ones: an unlinked account does not
become linked by being open.

### Schedules (#150)

`get_schedules` lists a budget's recurring payments: the name, the next date,
the amount, how often, whether it is paid or late, and the last time it
posted. Read-only, no parameters.

A schedule can happen once or repeat, its amount can be a figure or a range,
its payee can be a transfer, and whether it is paid depends on a window that
the date condition decides. Each of those shapes was found against a real
engine rather than assumed from the type.

The chat toolset has it too, so the chat set goes from 17 to 18.

### The library underneath (#219, #233)

`@actual-app/api` moved from 26.10 to ^26.11.0. `runBankSync` answers what it
did, which makes the bank sync report above possible. 26.11 also changes
password sessions (a new token on every sign-in, and changing the password
closes every session). What the server does with that (signing in again when
the session expires, counting the servers left alive, closing on exit) was
already adjusted in #232. Starting, starting again right away and closing
were checked live against a 26.11.0 server.

### Held money in the month (#265)

`hold_for_next_month` could set money aside, and nothing that read a month
showed it. `get_budget_month` and `get_budget_summary` now show the held
figure under what is left to assign, when there is some.

### Four replies that read as something else

- When the group hiding a category and a category share a name, the note said
  the name without saying it was the group. It says "The group X is hidden"
  now. (#266)
- `update_category_group` answered "Category group updated: Hidden: true"
  without naming which group. It names it now, with the old and new value.
  (#266)
- `delete_category_group` asked for a transfer target even when the group had
  no categories, and then said "Transactions transferred to: X" when nothing
  moved. An empty group needs neither. (#266)
- `transfer_between_categories` ending with "To Budget is now over" was true,
  but when the month was already over before the call, the sentence reads as
  though the move had done it. It now says "was already X over before this
  move, and is Y over now" when the move did not cause it. (#267)

### Also

- Four overrides to their patched versions: body-parser, fast-uri,
  ip-address, qs. (#281)
- `@modelcontextprotocol/sdk` to 1.32.2. (#278)
- Docker login action to 4.7.0. (#279)

## 0.11.0

Money that can be moved to and from what is not budgeted yet, two things an
envelope budget does that this server could not, and a smaller set of tools
for the conversations most people have with it.

### Moving money to and from "To Budget" (#114)

`transfer_between_categories` moved money between two categories and nowhere
else. Returning 500.00 you had overfunded meant working out the new budgeted
figure by hand and setting it; taking money out of what is still unassigned
meant the same in reverse.

`"To Budget"` is accepted now where a category goes, at either end. If you
also have a category called that, the call is refused and the refusal says
which id means which, rather than guessing.

Asking for more than there is to assign is allowed and reported: the month
can be over-assigned and Actual lets it, so refusing would be inventing a
rule it does not have.

The line Actual writes in the month's note for a move is written for these
too, in the same words.

### Holding money for next month, and carrying overspending (#138)

Two gestures an envelope budget has and this server did not.

`hold_for_next_month` keeps part of a month's unassigned money for the next
one. It adds to whatever is already held, which is what the app does, so the
reply gives the total rather than the amount you just asked for. When the
month has less than you asked to hold, it holds what there is and says both
figures. Pass 0 to release the whole hold.

`set_category_carryover` turns a category's overspending into something it
carries itself, instead of coming off next month's money to assign. It is not
one month: Actual writes the flag into every month from the one you give to
the last it has created, so the reply says which of them changed and how far
it reaches.

Both refuse a tracking budget, which has no envelopes for either to mean
anything in.

### A smaller set of tools, and a word about how they fit together (#222)

Every connection is sent the whole tool list before anything is asked: 43
tools, 39.2 KiB. Two things come out of that, and the second one matters
more: the context is spent whatever the conversation turns out to be about,
and a model choosing between 43 descriptions picks the wrong tool more often
than one choosing between 17.

`ACTUAL_TOOLSET=chat` offers the everyday set instead: reading the budget,
recording and categorising transactions, and moving budgeted money. 17 tools,
17.0 KiB, and 5.3 KiB with `ACTUAL_READ_ONLY=1` as well. `full` stays the
default, so nothing changes unless you ask for it.

The server also says, once at connection, the conventions that hold across
the tools: amounts written the way you say them, months as `YYYY-MM` or "last
month", names or ids, deletes that preview and wait, the duplicate check, and
that moving budgeted money creates no transaction.

One of those conventions was not true everywhere: a name that matched two
accounts, groups or payees was refused with the names alone, which is the
same name twice and nothing to choose between. Every one of those messages
carries the ids now.

### Categories and groups

- `update_category` says which category it changed, with its group, and the
  old and new value of each field. It used to answer with the fields alone.
  (#237)
- When you unhide a category whose group is hidden, the reply says the group
  is what is still hiding it, and which tool brings it back. (#247)
- A category group can be hidden or unhidden without renaming it. It could
  not before: Actual needs a name on every group update and the tool only
  sent one when you gave it, so hiding answered with an error about
  `toUpperCase` and changed nothing. (#260)
- `get_categories` leaves hidden categories out, as before, and now says how
  many it left out and how to ask for them: `include_hidden: true` lists them,
  each marked. Hiding a group leaves its categories' own flag alone, so those
  are counted apart: what brings them back is unhiding the group. (#238)
- The `actual://categories` resource answers the same question the tool does.
  It had its own rule and listed categories the app does not show. (#248)

### A name has to have something in it (#245)

Creating or renaming a category, a group or a payee with a name of spaces was
accepted, and Actual stored something invisible: findable afterwards only by
an id nobody wrote down. The same went for a zero-width space, a Hangul
filler, a lone combining accent and the other characters that render as
nothing.

All six refuse it now, before anything is written, and a name with padding
around it is stored without the padding.

### The desktop app being closed is not a server problem (#240)

The Actual desktop app runs its own server on 127.0.0.1:5007, and only while
the app is open. Closing it mid-session makes every call fail exactly like a
server that is down, and the reply said "check that it is running and
reachable", which sends you to look at a self-hosted server you do not have.

On that address the reply now says what it probably is, and how to tell it
apart from a sync problem: `repair_sync` answering that nothing is listening
is the difference.

### An icon (#223)

The project had none, so every directory showed a generic square. The listing
descriptions say what is different about this server rather than what it
connects to.

### Also

- The test runner moved two majors, to vitest 5. The full dependency tree had
  ten advisories, three of them critical, and every one of them was the
  runner; it has none now. The audit step on the development tree stops being
  informational: an advisory can be carried deliberately, by id and with the
  reason written beside it, and everything else at high or above fails the
  build. (#212)
- Dependabot's one group for GitHub Actions is two: the actions whose bumps
  CI exercises on the pull request that proposes them, and the Docker ones
  whose publishing half only runs while a release is being published. (#235)
- The actions themselves are at their current majors.
- The examples in the README and the fixtures in the tests use invented
  names and figures throughout. (#262)
- This release is published to npm with the workflow's own identity rather
  than a token that bypasses two-factor authentication: npm is taking those
  away, and a release would have stopped working on a date nobody was
  watching for. Provenance is asked for rather than hoped for, because npm
  swallows a provenance failure and publishes unsigned without the flag.
  (#241)

## 0.10.9

A server that would not go away, and two things `update_category` and
`create_rule` could not do.

### It leaves when you close the client (#219)

A server started over stdio ends when its client does, and the way that
arrives is the end of its input. Nothing here was listening for it, so
closing the client left the server running: with its copy of your budget
held open, and, from Actual 26.11, with a session on your server that
nothing ever clears.

That is where the servers in the startup warning came from. If you have
several of them running against one budget, the ones left by closed sessions
will not come back after this.

It now leaves on that, and on the signals, and on its way out it closes its
session and gives back the directory it was holding. A call that arrives
while it is leaving is answered with a sentence saying so, instead of
reaching a budget that is being closed.

What it waits for before closing anything is whatever it was already doing,
so a batch being written is never cut in half. There is a limit to that, and
it is worth saying plainly: a client that stops the server and waits will
see the write finish, and a client that gives it half a second, which is
what Claude Code gives, will cut a write that takes longer than that. The
write is lost whole in that case, never half, and nothing reaches your
Actual server.

Starting the server with its input already closed, which is what `docker
run` without `-i` does, now ends it at once instead of leaving it running.

### Hiding a category without renaming it (#218)

`update_category` could not hide or unhide a category unless you also
renamed it: Actual needs a name on every update and the tool only sent one
when you gave it. Hiding works now, and so does unhiding by name, which
could not work before because a hidden category is left out of the search by
name everywhere else.

When two categories share a name, which Actual allows across groups, what
you are asking for says which one you mean: unhiding is about the hidden
one, hiding or renaming about the one you can see. When both fit, the reply
names each with its group, whether it is hidden, and its id.

### create_rule takes a null stage (#220)

`stage` means "no stage" when it is absent, which Actual stores as null. A
client that fills every optional field with null was refused for saying
exactly that.

### Also

- The GitHub Actions this project runs are pinned to commits with the
  version in a comment, and Dependabot raises them. (#224)
- Actual 26.11 changes how password sessions work, and this release is ready
  for it: measured against the nightly, the whole suite and the session
  handling behave the same on both. The library itself moves in the next
  release.

## 0.10.8

Mostly the inside of the thing. Three changes show.

### A failure says the likely cause first (#206)

When a write does not reach your Actual server, or a read answers from an
older copy, the reply explains why. It used to explain Actual's wording
first and arrive at the one actionable sentence three clauses later. The
likely cause now opens it, and Actual's own words stay at the end as the
detail:

    The Actual server did not answer: check that it is running and reachable.
    That is what this almost always is. [...] Actual's own words: We had an
    unknown problem opening "..."

And the paragraph about another server running against the same budget is no
longer attached to every one of those. Two servers sharing a cache produce an
out-of-sync budget, and that is where it stays. A server that did not answer,
a session that expired and a key that cannot decrypt are not things another
server does, and saying so there read as the cause.

### Startup says how many servers are on this budget (#207)

A server whose data directory is already in use steps aside to a sibling, and
said so by naming the directory and one process. If sessions have been closed
without stopping their servers, several can be running at once, each with a
full copy of the budget on disk and each writing to the same Actual server.

Now it says how many there are, since when the oldest has been running, that
they are usually left over from closed sessions, and that closing them is
what clears it. Nothing is reclaimed automatically: a directory whose owner
is gone is reused already, and guessing about one whose owner is still there
is how two servers end up in one directory.

### Nothing moderate left in what gets published (#135)

`hono` and `@hono/node-server` were pinned at versions their advisories had
grown past. `npm audit --omit=dev` reported two moderate; it reports none.
Both arrive through the MCP SDK, which is on its newest release, so they are
pinned forward rather than waiting for it.

### Also

Internal, and none of it changes a reply:

- The unit tests run on Windows in CI, which is where a test comparing paths
  with forward slashes was failing for anyone who tried it there. (#172)
- The test files are type-checked, which nothing did before, and the eight
  errors that found are fixed. (#109)
- Tests that passed only in the order they were written now pass in any
  order. (#106)
- The integration harness cleans up its temporary directory when a run is
  interrupted, instead of leaving a budget database behind. (#101)
- Four guarantees the suite could not see are pinned: the reads its stale-read
  guard covers, that a date is refused where a month is wanted, that money
  rounds rather than truncating, and that every tool waits for the connection
  before it reads. (#118, #117, #112, #102)

## 0.10.7

What a reply tells you about what reached your budget. A write whose sync
failed used to come back as an error with the change already made, which is
the one answer that invites the retry that writes it twice, and a batch sent
with `allow_duplicate` read exactly like one with nothing wrong in it.

### A write that stayed on this machine says so (#162)

Actual writes to the copy of your budget on this machine and sends it on the
next sync. When that sync fails the change is here and nowhere else, which is
worth knowing and is not an error: the call did what you asked.

It used to answer `Error`, with a paragraph about restarting the server, and
the payee or the transaction was in the budget all the same. Measured against
a disposable server with the session expired, that is the worst of both
answers. Now the reply is the one you always got, with a note under it:

    Payee created:
      Name: Rent

    This is in the copy of the budget on this machine, and it did not reach
    the Actual server: the sync that pushes it failed. Nothing is lost, and
    the next sync that works will send it. Do not repeat the call to make it
    arrive, which would write it twice.

Any failed sync, not only an expired session. A server that is down and a
network that is not there leave the write in exactly the same place.

The note is about the call you just made and the sync that followed it. A
call that wrote nothing, such as one that refused a duplicate, says nothing
about reaching the server, and neither call in a pair sent at once can pick
up the other's trouble.

### It signs in again when the session expires (#162)

If your Actual server is configured with a password, this server now signs in
again by itself when the server says the session has expired, and sends the
change on the second attempt:

    The session with the Actual server had expired, so this server signed in
    again and the change reached the server on the second attempt.

Only for an expired session, and only with a password. It is kept well clear
of your server's own limit: at most twice an hour and twenty minutes apart,
because Actual starts refusing logins after five failed ones in fifteen
minutes, and that refusal would hide a wrong password behind an answer about
rate limits.

When it does not sign in again, the reply says which of the reasons it was,
rather than listing them all: the password was refused, there is nothing to
sign in with, it signed in too recently and how many minutes are left, or the
sign-in itself failed and why. With `ACTUAL_SESSION_TOKEN` there is no
password to use, so the reply says to issue a new token and set it there.

Reads already told you when their figures were stale, and why, since 0.10.3.

### repair_sync says when the repair did not finish (#162)

It ends in a sync, and that sync is what checks the rebuilt state against the
server. If it fails, the repair has not finished, and the tool reports it
instead of answering that the state was synced.

### A batch can let one row through (#175)

`allow_duplicate` was all or nothing: to let in the one row that really is a
second movement, two coffees of the same price on the same card on the same
day, the checks came off every row in the call. 0.10.6 listed that as known
and not fixed.

A row can carry the flag itself now. The complaint about that row is set
aside and every other row keeps its checks, against the rest of the batch and
against what is already in your budget. The checks on a bank's `imported_id`
are never bypassed, by either flag: a repeated id is the same movement rather
than a similar one.

### The checks run even when you allow duplicates (#175)

**This changes the reply to a call that passes `allow_duplicate`.** The checks
used to be skipped, so afterwards there was no telling that batch from one
with nothing wrong in it. They run now, nothing is refused because of them,
and the reply lists what they found:

    1 row went in with allow_duplicate, so what the checks found about it was
    not acted on:

      row 2  Checking  -4.50  2026-10-12
          repeats row 1: same account, date and amount.

Only the rows something was found about, grouped under their row and counted
as rows. A call that allows duplicates now asks your server what the checks
need, which it used to skip, so it does more work than before.

### create_rule describes the rule the way the listing does (#198)

`get_rules` and `delete_rule` have written a rule the same way since 0.10.6:
a figure as a figure, a true or false bare, a name where an id is stored, and
quotes only on what your budget holds as text. The reply to `create_rule`
still read your request back with quotes round everything, so the call that
made a working rule described it in the form that means a broken one. All
three go through the same describer now and cannot drift apart again.

Two more things read right. Every account has a payee carrying its name, the
one Actual uses for transfers to it, so an account and a payee sharing a name
is ordinary rather than ambiguous: the transfer one says what it is,
`PayPal (transfer)`, and the ordinary one is left alone, where both used to
be printed with a uuid beside them. And in a currency with no decimal places
the reply no longer adds a line saying that 1,500 is stored as 1500. That
line is there to show the integer behind a figure, and in a currency like
that the two are the same number, written once with a comma in it.

### Also

- The release workflow tells a rejected `server.json` from a slow registry,
  and retries only what is worth retrying. (#199)

## 0.10.6

Three replies that were not describing your budget. `create_transaction` read
your request back to you, `delete_rule` showed you the rule as the engine
stores it, and `get_rules` handed over everything whether or not you could
read it. Nothing was written wrongly in any of the three; what they told you
about it was wrong, or was too much to use.

### The reply says what was saved, not what was asked for (#184)

Actual runs your rules on every transaction it takes in, so the row that lands
can differ from the one you sent. The reply repeated the request, except for
one line: the category, which has read the row since 0.10.5. One sentence
spoke for the budget and the rest spoke for you, with nothing to say which was
which.

Found in the live test of 0.10.5. A rule that sets `amount` put the
transaction into the budget at -5.50, and the reply said `Amount: -4.40`, the
figure in the request. The budget had the right number and the reply did not.

Every value in the reply is now the one on the saved row, and a value a rule
decided says so, the way the category line already did:

    Amount:   -5.50 (set by one of your rules, asked for -4.40)

That covers the amount, the date, the payee, the notes and the cleared flag.
`Cleared` only appears when a rule decided it, since nothing has ever printed
it otherwise.

Three things the reply used to claim that had not happened:

A transfer a rule stopped. When you name one of your accounts as the payee,
the transaction is linked to a matching row there. A rule that then rewrites
the payee leaves it linked to nothing and the other account empty, while the
reply announced the transfer, the matching row and what the movement did to
your budget.

A transfer that went somewhere else, or in more than one direction. A rule can
point a transaction at a different account, and it can split one into parts
that each move on their own. The reply named one account and described one
movement. It describes each of them now, with the account each one reached and
what it did to your budget.

A category on a split. The reply said a category you asked for had not been
applied; Actual copies it onto every part, so it is applied, and the parts are
where it lives. The parts are read, and the reply says what each of them is
filed under and which of those a rule chose.

When the budget cannot be read back at all, the reply says that too, instead
of letting the request pass for a description of what is there.

`create_transactions` takes the figures in its transfer summary from the rows
as well, lists separately the rows that asked to be transfers and did not
become them, and ends with one line per row a rule changed. A batch nothing
happened to reads exactly as it did before.

### Deleting a rule shows you the rule (#186)

`delete_rule` prints what it is about to delete so you can check it is the
right one, and it printed the values as the engine stores them: an amount a
hundred times larger than the figure it means, a schedule's recurrence as its
stored configuration, and a payee as an id. The one thing that confirmation
exists for was the part that could not be read.

It now says it in the same words as `get_rules`, through the same code, so the
two cannot describe one rule differently again. The warnings come with it:
when the rule you are about to delete is one that breaks your imports, that is
worth knowing before you decide.

In both of them, quotes now mean one thing: this is the text your budget is
holding. A figure, a true or false, a recurrence in words and the name an id
stands for are printed as themselves. That puts a working rule and a broken
one on different lines for the first time:

    THEN set cleared = false        THEN set cleared = "false"
    THEN set amount  = -5.50        THEN set amount  = "-5.50"
    IF payee is Netflix             IF payee is "Netflix"

The left column works. The right column is a rule that means the opposite of
what it says, one that takes your next import down, and one that has never
matched anything. All three used to print like the left.

Two more things in the listing read properly now. A split action printed its
operation twice with the figure in cents and nothing about which part it was
for. A value written as a template printed as though the rule had none, since
the stored value is empty and the engine reads the template instead.

### Asking get_rules for fewer rules (#177)

The listing is around 161 bytes a rule, so a budget with 1500 of them answered
with 242 KB, which is a large part of an assistant's context spent on a list
nobody reads all of.

**If you have more than 100 rules, this changes the reply you get.** It
returns the first 100, and says how many there are, where the next page
starts, and how many of the rules it did not list carry a warning, so a page
cannot bury one. With 100 rules or fewer and no arguments, the reply is the
same as before, to the byte.

Three ways to ask for less:

- `flagged_only` gives the rules carrying a warning, wherever they are. This
  is the only way to find the ones 0.10.5 learned to warn about.
- `field` gives the rules that mention one field, such as payee, amount or
  category.
- `limit` and `offset` page through the rest.

### What Actual does, which this cannot change

Two things were measured against the engine while fixing the above, and
neither is something this server can decide:

- A rule that sets `account` depends on how the transaction arrives, which
  nothing said before. Measured on all three routes: a transaction recorded
  through this server stays in the account you named, because Actual writes
  that account over whatever the rule chose; one that arrives through a file
  import or a bank sync is moved by the rule; and so is one you apply the rule
  to by hand. So such a rule is not idle, it just does nothing to what this
  server writes, and the replies here are right to keep naming the account
  they were given.

  The note in `create_rule` has warned since 0.10.4 that moving a transaction
  this way can leave a duplicate after a later import. That warning is about
  the import route and it stands; it now says which route it is about.
- Actual takes the category off a transfer whose two accounts are both inside
  your budget, or both outside it, and it does so after the transaction is
  written. A category on that kind of transfer is not kept, whatever you ask
  for, and the reply says so rather than announcing one that is about to go.

### Known, and not fixed here

- `allow_duplicate` in a batch is still all or nothing. To let one legitimate
  repeat through, it switches off the approximate checks for every row in the
  call. The `imported_id` checks stay on. (#175)

## 0.10.5

Rules again, and amounts. The thread running through it is a value saved as
the text it arrived as, where Actual keeps something else: a figure, a true or
a false. The rule was created, it read back correctly, and then it either
never matched anything or did the opposite of what it says. One kind takes
your next bank import down with it and brings in none of that batch.

If you wrote rules through this server before now, the section on what to look
for is the part worth reading. `get_rules` does that reading for you.

### Amounts in a currency with no decimal places (#141)

Actual stores an amount as an integer in the currency's smallest unit, and
converts using that currency's own number of decimal places. This server
always used two. In JPY, KRW and IRR, which have none, every amount was out by
a factor of a hundred in both directions: asking to spend 100 recorded 10,000,
and a real 100 came back as 1. It was not a display problem, the wrong number
was what got written.

The decimal count now comes from the budget. It is read when the connection
opens and again after each sync, so a currency changed in the app arrives with
the next sync, and the write tools re-read it before converting anything. The
count also decides how many decimals an amount is printed with, so a yen is no
longer shown as "1,000.00".

`get_transactions` had the same hundred written into its amount filters, so in
one of those currencies a bound was compared against figures a hundred times
smaller and the reply read as if the account were empty.

Budgets in any other currency are unaffected, and so is a budget with no
currency set.

### A rule about an amount (#183)

`create_rule` passed the figure through as text. A condition was refused by
the engine, which answered "Failed creating a new rule" and said nothing about
which part was wrong, so no rule about an amount could be made here at all. An
action was saved without complaint, and then every import with a transaction
matching it died on `Can't convert to integer` and brought in none of its
batch.

The figure is now read the way every other amount here is, as you would say
it: 45.50, not 4550. The reply says it back with the stored integer beside it,
because that reading is the thing that was wrong.

What is not a figure is refused by name instead of by the engine. An empty
value used to be saved as zero, which in an action set every transaction it
matched to nothing. "0x10", "1e3", ".5" and "45." are all numbers to
JavaScript and none of them is how anyone writes an amount. More decimals than
the currency has are refused rather than rounded, because rounding saves a
figure you did not write.

On an amount the operators are `is`, `isapprox`, `gt`, `gte`, `lt` and `lte`.
`isNot` is not one of them, and it was what this server's own advice offered.
Spending is negative, which the description now says: "more than 45.50 spent"
is `lt -45.50`.

### Rules about cleared and reconciled transactions (#185)

The same fault on the two fields Actual keeps as true or false. A condition
was refused outright, so a rule about a cleared transaction could not be
written here. An action was saved, and then read for its truth, which is where
it got interesting: any text that is not empty is true, so `set cleared =
"false"` marked every transaction it matched as cleared. The opposite of what
it says, on every import, with nothing reporting it. `"0"` meant true for the
same reason.

Both are read as real values now. Write `true` or `false`, and `yes`, `no`,
`1` and `0` are understood as well, in any case. Anything else is refused by
name rather than quietly meaning true. `is` is the only operator these fields
take, so "not cleared" is written `cleared is false`.

`transfer` and `parent` are refused as conditions. Actual lists them beside
`cleared` and `reconciled`, but it never hands them to a rule when one runs:
a transaction carries them under different names, so the condition is always
false. Such a rule is created, reads correctly, and does nothing on an import
or a bank sync. It would still match if you applied it by hand from the rules
page, and the refusal says so rather than telling you it can never work.

A value sent as a real boolean or a number, which is what a client does
without thinking, is accepted now instead of being refused by the schema.

### Rules that break your next import (#187)

A rule's action writes onto the transaction, so a field Actual keeps no column
for cannot be written at all. `transfer`, `parent` and `saved` were accepted
anyway, and then every import with a transaction matching the rule failed as a
whole:

    Field "transfer" does not exist on table transactions

It is not the matching row that is lost, it is the batch. Three transactions
imported with one of them matching, and none of the three arrived, so a bank
sync stops bringing anything in and nothing points back at the rule.
`category_group` was accepted too and did nothing at all: a rule that reads as
though it files transactions and has never filed one.

All four are refused now, each with the reason it is refused for. The fields a
rule can set are checked against Actual's own table rather than against a list
written here, which also means `date`, `imported_payee` and `amount` are
offered: all three worked and this server never said so.

### A rule that sets a category now says so (#190)

A transaction recorded without one came back with no mention of a category,
and a rule had given it one. It read as uncategorised, and the category turned
up later in a report, which is an expensive place to find out that a rule is
wrong. The reply names it as the rule's doing, and says so too when the rule
split the transaction instead.

On a transfer out of the budget the reply used to announce the category and
then ask for one in the same breath. It says where the transaction counts
instead.

### Schedule rules are readable (#182)

Actual writes a rule for every schedule, and all three interesting parts of it
came out unreadable: the date as `[object Object]`, the amount in cents, and
the link printing the operation twice instead of naming the schedule.

A schedule's date is described in words now: how often, on which day or
weekday, from when, until when or how many times, and whether weekends move
it. The amount is money, with the direction said, because a rule about 4,500
or more spent is stored as a positive figure and read as income without it.
The link names the schedule.

What cannot be described is shown as it is stored rather than guessed at. The
fifth Monday of the month and the days counted back from the end used to fall
through to a sentence that was wrong rather than incomplete: "every month on
Monday" for a schedule that falls in November, March and May.

### What to look for in the rules you already have

Refusing new ones does nothing for the ones already saved, and these cannot be
spotted by reading them. `get_rules` marks them, and counts them at the end
with a line saying what each kind does:

- A figure held as text, which is the one that takes your next import down.
  Both it and a correct rule print as money, so there is no telling them apart
  by eye.
- A figure held as nothing, which sets every transaction it matches to zero.
  The import succeeds, which is what makes it hard to notice.
- A word where true or false belongs, which means true whatever the word says.
  An empty value is marked too, and it means false.
- A condition Actual never runs on its own.
- An action on a field with no column, which fails every import that matches
  it, and one on a field that is not stored, which does nothing.

A rule whose value comes from a template or a formula is left alone, since
that is how the app's own editor writes some of them and the stored value is
not what it uses.

### Known, and not fixed here

- `allow_duplicate` in a batch is still all or nothing. To let one legitimate
  repeat through, it switches off the approximate checks for every row in the
  call. The `imported_id` checks stay on. (#175)
- `delete_rule` prints a rule's values as they are stored, so the confirmation
  is harder to read than the listing. (#186)
- `create_transaction` echoes the payee and notes it was given rather than
  what the rules left behind. (#184)

## 0.10.4

Rules are most of this release. Four bugs with one shape: the rule was
reported as created, it appeared in `get_rules` like any other, and it never
fired. A rule that does nothing leaves no trace of itself, so if you wrote
rules through this server before now, the section on what to look for is the
part worth reading.

### A rule on a payee now runs (#167)

Actual stores a payee in a rule by its id. `create_rule` saved the name as
typed, so `IF payee is "Amazon" THEN set category = "Groceries"` was created,
listed, and matched nothing. An action that set a payee was worse: it left the
transactions it touched pointing at a payee that does not exist.

Names are resolved to ids before the rule is saved, in conditions and in
actions. An exact name wins, whatever the case; part of a name works when only
one payee fits; a name that fits more than one is refused and the reply lists
them, rather than quietly putting the rule on "Amazon Prime". A name that
matches nothing is refused as well, in an action too, so a typo does not become
a new payee that the rule then moves transactions to. The hidden payee Actual
keeps for each account, for transfers, is not matched by name, so a rule on
"Checking" does not catch every transfer into that account.

Found and fixed by @bubbletroubles in #168, who reported #169 along the way.

### The other three fields a rule keeps by id (#170, #171)

`account` and `category_group` had the same bug, and are resolved the same way
now, in conditions and in actions. All four fields match by id or by a whole
name, because a name matched loosely in one field and strictly in another is a
difference nobody sees until a rule does something nobody asked for.

`oneOf` and `notOneOf` had never worked from here. The engine wants a list and
a single string went out, so it answered "Failed creating a new rule" and said
nothing about which part was wrong. They take a list now, each element resolved
on its own, and one unusable element refuses the whole rule rather than saving
half a list. `oneOf` on a field that cannot take a list is refused here, with
the field named, instead of by the engine.

Setting an account in an action now says what it does: it moves the
transaction to that account, which is not what everyone expects from a rule.

A closed account cannot go in a rule at all. It comes back from neither
`getAccounts()` nor a query, so naming it fails and so does its id, and the
message says to reopen the account rather than leaving you to guess.

### A text operator on a field stored by id is refused (#169)

`payee contains "Netfl"` never matched Netflix, and `payee contains "-"`
matched nearly every transaction, because what the engine compares against is
the id, and a UUID is mostly hyphens. Measured on a fresh budget: a rule keyed
on a category's name did not fire, one keyed on the first characters of its id
did, and `doesNotContain` on the name fired on everything, which is the same
fact from the side that does damage unnoticed.

`contains`, `doesNotContain` and `matches` are refused on all four fields the
engine keeps by id, and the message names the way out instead of only the
refusal. For matching a payee as text there are two fields, and neither is the
one that always works: `imported_payee` holds the text the row arrived with,
which is what someone reaching for `payee contains` usually wants and the only
one that fires on the first charge from a shop you have never seen;
`payee_name` compares against the payee's current name, once that payee
exists.

### What to look for in the rules you already have

Rules written before this release are still there, and the broken ones cannot
be spotted by reading them: the condition looks ordinary and what makes it
wrong is invisible. `get_rules` now does that reading for you.

- It reads all four id fields back as names, in lists and in actions, so a
  rule no longer comes back as a row of UUIDs.
- It marks a condition that holds a name where an id belongs, which is a rule
  that has never matched anything, and tells that apart from an id that
  resolves to nothing, which was pointing at something since deleted.
- It marks a text operator on an id field, says what it compares against and
  what to use instead, and counts them at the end, which is the part worth
  acting on in a long list.

It also stopped calling working rules broken. `category is null` fires on
transactions with no category and is shown as "(none)" rather than as the word
null; a rule on a closed account says the account can be reopened and no
longer suggests deleting anything; an id written in a different case gets its
own line with the name, because the engine compares ids exactly; and an empty
list, which matches nothing, used to print as an empty string with no warning.

### One payment, two banks, two dates (#161)

A card payment appears on both statements, as money leaving one account and
arriving at the other. 0.10.3 recognised the two sides when they were dated
the same day and the other side was already in the budget. A monthly import
produces two cases it did not cover, and both wrote the payment twice:

- The other side arrives in the same batch as an ordinary row, because the
  card statement calls it "PAYMENT RECEIVED" rather than naming an account.
- The two banks post it on different days, which is the normal case.

Both are recognised now, within a day either side, and the reply says which
rows it took to be the same movement and on which dates, so you can tell it is
wrong. Rows are paired one to one: three payments of the same amount in one
week stay three payments. `create_transfer` makes the same check before
writing.

### reconcile_account stays inside the window it names (#179)

A date range written as one object drops its upper bound in AQL, with no
error. Measured over five consecutive days, asking for the 24th to the 26th
returned the 27th as well.

`reconcile_account` used that form in both of its searches, so transactions
dated after the cutoff were offered as explanations for a difference the
compared balance does not count, and a row on another account eleven days past
the cutoff was offered first, as the most telling. The closing line counted
them too. The correct form now lives in one place, with a test over the syntax
tree that fails on the wrong shape anywhere in the source.

### Known, and not fixed here

- In a currency with no decimal places (JPY, KRW, IRR), amounts are out by a
  factor of a hundred in both directions: asking to spend 100 records 10,000,
  and a real 1,000 is reported as 10.00. Budgets in any other currency are
  unaffected. (#141)
- `allow_duplicate` in a batch is still all or nothing. To let one legitimate
  repeat through, it switches off the approximate checks for every row in the
  call. The `imported_id` checks stay on. (#175)

## 0.10.3

### Your reads now see what the Actual app sees (#126)

A server left running answered from the copy of the budget it had downloaded.
Two transactions recategorised in the app came back with their old figures
three times, until a bank sync happened to move it, and nothing said the
figures were behind.

Every read now pulls from the Actual server first. Three limits keep that from
costing a round trip on every call: a copy pulled less than a minute ago counts
as current, a read waits at most 20 seconds for the pull, and after a pull that
fails or runs past that the next minute of reads answers from the local copy
instead of trying again.

When the pull did not happen the reply says so, how old the figures are, and
why: an out of sync budget points at `repair_sync`, a refused login at your
credentials, an expired session at restarting the server. Without that, a
server that is down goes quietly back to answering with figures from hours ago.

If you run this as a process that stays up, an always on bot or a service,
there is a section in the README that covers it: "Running it for days at a
time".

### A batch can record the transfers a month of entries contains (#154)

`create_transaction` has treated a payee that names one of your accounts as a
transfer for a while. `create_transactions` refused the same row and sent you
to `create_transfer`, saying a batch could not mix transfers with ordinary
rows, which was not true. So a month of entries, where the card spending, the
payment that clears the card and a contribution that leaves the budget all
arrive together, had to be split up and sent one movement at a time.

The batch now applies the same rule, and the reply lists the rows that became
transfers at the end, with the direction and what each did to your budget.

Two checks came with it, because a transfer writes two rows:

- Reading a card payment off both statements gives two rows that are one
  movement seen from each account. Sending both used to record the payment
  twice. They are now recognised as the same movement, and a there and back on
  the same day still goes through.
- A transfer whose other side is already in the target account, imported from
  your bank, is refused before it lands on top of it, rather than leaving the
  money showing up twice.

Account names are also matched more carefully: a payee with spaces around an
account name is recognised, and two accounts whose names differ only in case
are refused rather than guessed between.

### Currency reconciliation says what it is comparing (#108)

`reconcile_currency_residual` compares against every transaction in the account
up to today, which is unchanged, and the adjustment it writes is the same
amount as before.

What is new is that it tells you how much of that figure is not marked cleared,
what the marked rows come to on their own, and what the adjustment would have
been against that. A bank statement generally shows only what has posted, so if
your account holds rows nobody has ticked off, the two figures may not be
measuring the same thing. It does not decide that for you, and nothing appears
when every row is marked.

The adjustment is now written marked as cleared.

### A correction to 0.10.2

0.10.2 said a transfer keeps its category in every case. Between two accounts
that are both outside your budget it does not: Actual discards it, because
nothing could count it. The row is there for a moment after it is written and
then the category is gone, which is why it was recorded the other way round.
Both tools now say what happens instead of claiming the category is stored.

### Known, and not fixed here

- In a currency with no decimal places (JPY, KRW, IRR), amounts are out by a
  factor of a hundred in both directions: asking to spend 100 records 10,000,
  and a real 1,000 is reported as 10.00. Budgets in any other currency are
  unaffected. (#141)
- In one batch, a payment sent as a transfer from one side and as an ordinary
  row from the other is not recognised as the same movement, and neither is one
  whose two sides are dated a day apart. (#161)

## 0.10.2

Five things that went wrong in use, and one of them changes how a transaction
is recorded, so it is worth reading before you update.

### A payee that is also an account name (#137)

Writing another account's name as the payee is how you ask for a transfer, and
that is unchanged. What changed is what happens when you also give a category.

A prepaid card topped up at a station called "Fuel Station" means there is an
account by that name and a shop by that name. Asking for
`payee: "Fuel Station", category: "Fuel"` used to move money between the two
accounts, drop the category, and leave you to delete it and start again.

Now the category decides, but only between two accounts that are both inside
your budget: there the money has not gone anywhere, so a category means you
are recording a purchase. If either account is outside the budget the money
really is crossing its edge, so it stays a transfer and keeps the category.
That covers putting money into an investment account with a category on it.

Either way, when it does make a transfer, the reply says so: which account,
which direction, and whether the money entered your budget, left it, or only
moved inside it.

### Fixes

- The duplicate check now covers transfers and split transactions. Before, only
  a plain transaction was checked, so the same transfer or the same split could
  be recorded twice with no warning. A transfer is a repeat when it is between
  the same two accounts on the same date for the same amount, and a split is
  judged on its total, which is what your bank shows. Two identical transfers
  on one day are ordinary, a withdrawal split across two operations or a card
  paid twice, so `allow_duplicate` still creates it. (#98)
- Sending two rows with the same `imported_id` in one call wrote both of them,
  while the tool promised that resending a batch could not duplicate anything.
  A bank id identifies one movement within one account, so two rows carrying it
  are refused, and `allow_duplicate` does not override that: the same id in two
  different accounts is two movements and is still written. (#143)
- `get_transactions` returned an empty list when you filtered by a category's
  id instead of its name, which reads as "this category has nothing". It takes
  either now, and when nothing matches at all it says so rather than showing an
  empty list. (#136)
- Actual reports an unknown problem opening your budget for anything it has no
  specific case for, including a sync that failed while the budget was already
  open, so the message sent people to check a file, a sync id and a password
  that were all fine. It now explains what that sentence covers, and what to do
  depends on what Actual said underneath: a wrong encryption password, an
  expired session or a damaged local copy are each named, and the server is
  pointed at only when no more specific reason came with it. Actual's own
  wording is kept after the explanation. (#142)

### Known, and not fixed here

- In a currency with no decimal places (JPY, KRW, IRR), amounts are out by a
  factor of a hundred in both directions: asking to spend 100 records 10,000,
  and a real 1,000 is reported as 10.00. Budgets in any other currency are
  unaffected. (#141)
- The duplicate check for transfers only looks at transfers. A row imported
  from your bank that was never linked to its other half is not one, so a
  transfer you create afterwards is not matched against it.

### Maintenance

- Dependency updates for Actual's library and the MCP SDK are now watched
  daily, so a release that this server cannot open is noticed here before it is
  noticed in someone's budget. (#146)

## 0.10.1

A patch release, and one that asks something of you before you install it: see
*Before you update* below. Five things that went wrong while this server was in
use, and one that is still open.

### Before you update

- **Node 22.14 or newer.** Actual's SQLite library is built against N-API 10,
  which arrives in that release; on an older Node it crashes rather than
  failing, with no message. The server now refuses to start there and says so.
  The Desktop Extension runs on the Node that Claude Desktop ships, which has
  been newer than this every time it was checked.
- **On Linux, glibc 2.34 or newer.** The SQLite library Actual uses ships a
  Linux binary that requires it, so Debian 11, Ubuntu 20.04 and RHEL 8 cannot
  run this release directly. The Docker image carries its own glibc and works
  on all of them.
- **If your Actual server is older than 26.10, update it first.** Opening your
  budget with this version migrates it to the newer format, and the next sync
  uploads that. An Actual app still on the older version can then no longer
  open it. Actual's own apps do this too when they update; the
  difference is that this one can reach your budget before you have updated
  anything else. The server now warns about this on startup, before it
  downloads anything.
- **Installing from a clone** needs Python available, or `npm ci
  --ignore-scripts`. Nothing is lost by the latter: it is what the extension
  and the Docker image already do.

### Fixes

- With Actual 26.10, the Desktop Extension could not open budgets at all: every
  tool answered `No budget file is open`, and nothing in the logs said why. The
  budget had been migrated by the newer Actual and the extension carried an
  older library, which cannot read it. This version carries Actual 26.10, so it
  opens. And when a budget cannot be opened for any reason, the server now says
  which reason and what to do about it, instead of naming a file. (#139)
- An Actual server that accepted the connection and then stopped answering held
  every write for five minutes. There is now a 60-second limit on how long this
  server waits for your Actual server to *start* replying; the reply itself can
  take as long as it needs, so a slow budget download is not cut off. Raise it with
  `ACTUAL_HTTP_TIMEOUT_MS`, or with *Server reply timeout (ms)* if you use the
  desktop extension. Worth knowing if your bank is slow: of the bank sync
  providers, GoCardless was the only one without a limit of its own, so it is
  the one this setting governs. (#99)
- Two tool calls arriving together could each act on a budget the other was
  halfway through changing. A delete and a create sent at once refused the new
  transaction as a duplicate of the row the delete had just removed; a batch
  sent beside a single create wrote the same movement twice; and a batch could
  write into an account that had just been deleted, leaving a row no account
  view can show. Every tool that changes transactions now takes its turn,
  including batches, bank syncs and deletes. One consequence to expect: while a
  bank sync runs, other writes wait for it. (#111)
- `transfer_between_categories` leaves a note on the month saying what moved,
  and it formatted the amount as though every currency had two decimal places.
  In a currency that has none, the note read a hundred times too small: moving
  10,000 was written down as 100.00. It uses the budget's own currency now.
  This was the note's wording only; in those same currencies the amount you ask
  for is still converted wrongly, which is the open bug listed below. (#115)
- `category_trends` divided one month by the next even when the sign had
  changed, so a category that stopped spending and started receiving money was
  reported as a fall of 707.5%. It now says the direction changed, in both the
  single-category and the top-categories view, and the average no longer mixes
  reimbursements in with what was spent. (#133)

### Known, and not fixed here

- In a currency with no decimal places (JPY, KRW, IRR), amounts are out by a
  factor of a hundred in both directions: asking to spend 100 records 10,000,
  and a real 1,000 is reported as 10.00. Budgets in any other currency are
  unaffected. (#141)

## 0.10.0

Most of this release comes from using the server against a real budget and
finding that it reported figures it had not checked. Several of the arithmetic
fixes below are numbers someone had already read and believed.

### New

- Compare an account against the balance your bank reports, and get back what
  might explain a difference: a charge entered twice, the amount sitting on
  another account, a row dated past the cutoff. When nothing explains it, it
  says so instead of offering a coincidence. `reconcile_account` (#85)
- Record several movements in one call. Twenty-two movements of one day used to
  be twenty-two calls, and sending them at once took the server down. Every row
  is checked before anything is written, so a batch is created whole or not at
  all. `create_transactions` (#83)
- Move budgeted money between categories, instead of two transactions that
  cancel out and stay on the card forever. `transfer_between_categories` (#86)
- Adjust a budget by saying "10,000 more" rather than working out the absolute
  figure by hand. `update_budget_amount` with `mode: "delta"` (#84)
- Rename an account without opening the Actual app. `update_account` (#87)
- Ask for a past period directly: `month` anchors the window in
  `category_trends` and `get_category_balance`, and their defaults are defaults
  rather than limits. (#90)
- Search notes and payee text, including the note on the split a transaction
  belongs to, and list the transactions that still have no category. (#81, #82)

### Fixes that change figures you may have read

- A category marked as income inside a spending group was counted as spending.
  A salary showed up in the spending breakdown, `include_income: false` did not
  exclude it, and the share column read 104.2% of a total it was inflating.
  Income is now decided per category, in every tool that asks. (#116)
- `spending_by_category` did not follow split transactions and counted accounts
  outside the budget. Both halves of a split were invisible to it, so a
  category could be missing from the report altogether. On one real month the
  gap was 35,718.22. (#130)
- Money coming in was reported as money going out: a refund was listed as under
  budget by its whole amount, projected as spending, and trended as a month of
  expense. (#131)
- Spending shares could add up to more than 100%, because a category whose net
  was positive shrank the total every other row was divided by. (#128)
- A read issued immediately after a write could answer from before it, so a
  tool could report the state it had just replaced. (#105)
- Reconciling an account that holds transactions dated after today booked the
  difference as currency drift. A weekend card purchase posted with Monday's
  date is routine here, so the tool now reports those rows and books nothing
  until told whether your bank already counts them. (#100)
- `get_budget_month` compares what the budget module reports against the
  transactions behind it, and warns when they disagree. (#80)
- A write that reports failure may already have applied. The error now says
  what to check before retrying, because the retry is what duplicates. (#79)
- Creating a transaction that matches one already on the same account, date and
  amount reports the existing one and creates nothing until told otherwise.
  (#88)
- `delete_transaction` previews what it will delete, including rows dated in the
  future, which it used to preview as nothing and delete anyway. (#103)

### Changes you may notice

- A month outside 01-12 is refused everywhere a month is accepted. `2026-13`
  used to be taken and written to a month no reader ever looks at. (#90)
- `repair_sync` refuses to run when nothing is listening at your server. A
  closed desktop app and a broken sync state fail the same way and it can only
  fix one of them. (#89)
- In `spending_by_category` the share column is now "% of spending", and a row
  that brought money in is shown without a share rather than with one. The
  footer separates spending, money in, and the net. (#128)
- `budget_vs_actual` no longer counts a category that received money into its
  under-budget total, and `spending_projection` counts categories already over
  budget, including those with nothing budgeted at all, which it used to report
  as zero at risk. (#131)

### Documentation

- The desktop extension is documented first, since it is the only route that
  needs no JSON edited, and it does not need Node installed.
- Setup for Codex and for ChatGPT, and no more pasting JSON for Cursor and VS
  Code users.
