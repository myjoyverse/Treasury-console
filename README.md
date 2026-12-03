# Treasury console (prototype)

A console for a finance team to run a crypto treasury under written rules: who
can pay, how much, to whom, and when a second person must approve. Approvers
approve from their phone with a passkey (fingerprint or face unlock).

**This is a prototype on test networks.** It uses Solana devnet, Ethereum
Sepolia and Bitcoin testnet4, where coins are free and worthless. It is not
secure and must never hold real money. The page "Who controls what" in the
console explains why.

It runs on the public [ika devnet pre-alpha](https://github.com/dwallet-labs/ika-pre-alpha).
Until the ika policy engine is available, the rules live in our own small
Solana program (`programs/treasury-rules`). Every screen talks to the rules
through one interface, `TreasuryRules` in `packages/core/src/rules.ts`, so the
policy engine can replace the program later without changing the screens.

## What you need

| Tool | Why | Install |
| --- | --- | --- |
| Node.js 22.12 or newer | Runs everything | [nodejs.org](https://nodejs.org) |
| Rust | Builds the rules program | `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh` |
| Solana CLI (Agave) | Deploys the rules program | `sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"` |
| ngrok (recommended) | Gives your phone a permanent https address for the console (passkeys need https) | macOS: `brew install ngrok`. Others: [ngrok's downloads](https://ngrok.com/download) |
| or cloudflared | A temporary address instead, with no account | macOS: `brew install cloudflared`. Others: [Cloudflare's downloads](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) |
| A phone with passkeys | Approving payments | iPhone (iOS 16+) or Android 9+ with a screen lock |

You do not need Anchor or any wallet app.

## From a clean start: the seven steps

### 0. Install and set up

```sh
git clone https://github.com/myjoyverse/treasury-console.git
cd treasury-console
npm install
npm run setup
```

The first run creates test keys in `keys/` (git ignores it) and prints the
backend's address. It needs about 6 devnet SOL to deploy the rules program.
If the automatic top-up fails (the public faucet is often busy), get devnet SOL
at [faucet.solana.com](https://faucet.solana.com) for the printed address, then
run `npm run setup` again.

Setup then builds and deploys the rules program, creates two wallets on the
ika network (one for Solana, one shared by Ethereum and Bitcoin), and puts 0.5
devnet SOL in the treasury. It takes a few minutes the first time. You can run
it again at any time: it skips what is already done.

Then start the console:

```sh
npm run dev
```

and open <http://localhost:5173>.

### 1. Create the organization

Name the organization and its three people: you (admin), an approver and an
auditor. This browser becomes your admin console. Creating the organization
also hands both wallets over to the rules program, so from then on nothing can
be signed for the treasury unless the rules allow it.

Tip: on the People page, download your console key and keep it safe. Without
it, a new browser can only look.

### 2. See the balances

The Overview shows the treasury's balance on each network, with an approximate
dollar value (today's price of the real coin, for scale). Solana already has
0.5 test SOL. To try Ethereum and Bitcoin too, copy each deposit address from
the Overview and request test coins:

- Ethereum Sepolia: [Google Cloud faucet](https://cloud.google.com/application/web3/faucet/ethereum/sepolia)
- Bitcoin testnet4: [mempool.space faucet](https://mempool.space/testnet4/faucet)

### 3. Write the three rules

On the Rules page, add a pretend supplier as an approved recipient. To get an
address, run `npm run demo-addresses` and use the Solana line; name it "Acme
Supplies". Then add three rules, in this order:

1. **Approved recipients only**: block payments to anyone not on the list.
2. **Limit per payment**: for example, block anything over 0.2 SOL.
3. **Second approval above an amount**: for example, hold anything over
   0.01 SOL until two people have approved it.

Rules are checked from the top; the first one that applies decides. Save.

### 4. Send three payments

On the Payments page, while you fill in a payment, a line under the form says
what the rules will do. Request:

- **Allowed**: 0.005 SOL to Acme Supplies. It is sent within a minute or two.
- **Held**: 0.05 SOL to Acme Supplies. It waits for a second approval.
- **Blocked**: 0.005 SOL to an address that is not on the list (run
  `npm run demo-addresses` again for one).

A Solana address that has never held SOL can only receive 0.001 SOL or more.

### 5. Approve the held payment on a phone

In a second terminal, run:

```sh
npm run phone
```

and keep it running. It gives the console an https address that your phone
can reach. Set up the permanent address first (next section), or it uses a
temporary one. On the People page, choose **Set up their phone** next to the
approver. Scan the code with the phone's camera, open the link and create a
passkey. Back on the People page, **Accept passkey**.

On the phone, go to approvals, open the held payment and approve it with your
fingerprint or face. The payment is sent within a minute or two.

A passkey belongs to the web address it was created on. With the permanent
address, passkeys keep working when `npm run phone` restarts. With the
temporary one, the address changes on each restart and phones need setting up
again. The People page says which one is in use.

#### A permanent phone address (ngrok, free)

Do this once:

1. Create a free account at [ngrok.com](https://ngrok.com) and install ngrok
   (see "What you need").
2. On the ngrok dashboard, copy your authtoken.
3. On the dashboard's Domains page, take your free domain (it looks like
   `something.ngrok-free.app`).
4. In `.env`, fill in both:

   ```sh
   PHONE_URL=https://something.ngrok-free.app
   NGROK_AUTHTOKEN=paste-your-token-here
   ```

   `.env` is ignored by git, so the token stays on this computer. If your
   `.env` is older and lacks these lines, add them.
5. Restart `npm run dev` (it reads the address at start), then run
   `npm run phone`.

The first time a phone opens the address, ngrok shows its own warning page
about visiting the site. Tap **Visit Site**. Anyone who has the address can
open the console page, as with the temporary address; approving still needs a
member's passkey.

### 6. See why a payment was blocked

Open the blocked payment on the Payments page. It names the rule that stopped
it, and what to do next.

### 7. Read the history

The History page lists every rule, change, approval and payment, newest first,
read from the public record the rules program writes.

### Time lock

A fourth rule, **Wait before sending large payments**, makes payments over an
amount wait, for example 24 hours, before they are sent. For a quick try, set
it to 1 minute over 0.005 SOL.

- The wait starts once the payment is fully approved. A payment that also
  needs a second approval waits for that first.
- Time locks apply on top of the other rules, wherever they are in the list.
  If two apply, the longer wait counts.
- During the wait, the payment shows when it will be sent. Any admin or
  approver can cancel it: in the console on the payment's page, or on their
  phone under "Approved, waiting to send". A cancelled payment is never sent.
- The rules program itself refuses to release the payment for signing before
  the wait is over.

### Spending limit per period

A fifth rule, **Spending limit per period**, caps the total paid out on a
network over a period: for example, at most 1 SOL per day. The single-payment
limit checks one payment at a time; this one adds them up. For a quick try,
pick the 5-minute period.

The period is one of two kinds:

- **A calendar day, week or month.** It is counted in UTC, and a week starts
  on Monday. A calendar day therefore ends at midnight UTC, which is not
  midnight where you are unless you are on UTC.
- **A fixed length from the first payment** (1, 7 or 30 days). It starts with
  the first payment counted in it.

- Each network has its own total, in that network's coin.
- A payment counts from the moment it is requested, so payments waiting for
  approval or in a time lock already use up the limit. A rejected or cancelled
  payment gives its amount back. Blocked payments never count.
- A payment that failed to send still counts. The rules program cannot see
  the other networks, so it cannot tell that a transfer did not go through.
- Like time locks, spending limits apply on top of the other rules, wherever
  they are in the list.
- A blocked payment's page names the rule, says how much is left and when the
  period ends. The Overview and the Rules page show how much of each limit is
  used.
- Saving the rules again keeps a limit's running total, as long as its name,
  period and person are unchanged. Changing any of them starts it from zero. A payment requested before the rules were saved gives nothing back
  when it is later rejected or cancelled.

### Limits for one person

The two limits, **Limit per payment** and **Spending limit per period**, each
have a blank for whose requests they apply to: **anyone**, or one named
person. With a person picked, the limit looks only at payments that person
asks for.

- "Asks for" means the person who files the payment request. Who approves it
  does not matter: a payment Sam asks for counts against Sam's limit even when
  Alex approves it, and a payment Alex asks for never counts against Sam's.
- Only admins and approvers can be picked, because auditors cannot ask for
  payments.
- A limit per payment for one person is checked in the list's order like any
  other rule, so place it above a rule that would decide first. A spending
  limit for one person applies on top of the other rules, and next to a
  spending limit for everyone: both must have room.
- A limit for one person does not limit the team. Two people with 1 SOL a day
  each can pay out 2 SOL a day together; add a limit for anyone to cap the
  total.
- Changing the person on a spending limit starts it from zero: one person's
  total is never handed to another.

### Limits in dollars

The two limits can be counted in **US dollars** where they are otherwise in
each coin's own unit. Pick "US dollars" at the end of the rule's sentence and
fill in a dollar amount per network. Switching the unit clears the amounts,
so that 10 SOL never turns into 10 dollars by itself.

How a payment gets its dollar value:

- The price comes from Pyth, a network that publishes signed prices. Pyth
  keeps a price for SOL, ETH and BTC in accounts on Solana devnet.
- When a payment is requested, the console hands the coin's price account to
  the rules program. The program accepts it only if Pyth's own program owns
  the account, the price is marked fully verified, and it is the price of
  the right coin. The console cannot make up a price.
- The payment is valued once, at that moment, on the high side of the range
  Pyth states for the price. Later price changes do not change what a
  spending limit counted, and a cancelled payment gives back exactly the
  dollars counted for it.
- **A price over 10 minutes old is not used: the payment is blocked**, and
  its page says so. The Rules page shows each price and its age.

What to know before relying on it:

- The limit is only as correct as the price. This prototype reads one price
  source and does no checks of its own on it.
- On devnet, Pyth updated the SOL and BTC prices every minute or so when
  this was written (December 2026), and the ETH price was hours old. Without
  a Pyth API key (see the last point), payments on Ethereum under a dollar limit are
  blocked while that is so. Limits in ETH are not affected.
- Each network still has its own total. A dollar limit of $1,000 a day on
  Solana and on Ethereum allows $2,000 a day in all.
- The second-approval and waiting rules stay in coin units.
- With `PYTH_API_KEY` in `.env`, the console fetches Pyth's newest signed
  price and places it in the same devnet account when the one there is more
  than 8 minutes old, just before a payment is checked or requested. Pyth's
  own program verifies the signatures before it stores the price, so the
  console still cannot make one up. This costs the fee payer a small devnet
  fee each time. Pyth's price service has asked for a key since August 2026:
  sign up at https://app.pyth.com/signup. **This step has not yet been run
  against Pyth's service** (no key was available when it was written).

### Freeze

On the Overview, **Freeze all payments** stops every outgoing payment at once,
including ones already approved or past their wait. While frozen, nobody can
approve, but anyone who can approve can still cancel. Admins and approvers can
freeze; only admins can unfreeze.

## When the ika pre-alpha is reset

The pre-alpha is wiped from time to time, and the treasury's wallets disappear
with it. Run `npm run setup` again: it notices, makes new wallets, and the
console asks you to create the organization again. If ika moves to a new
program address, put it in `.env` as `IKA_PROGRAM_ID` first.

To start over on purpose: `npm run setup -- --fresh`.

## Updating to a new version

After `git pull`, run `npm install` and `npm run setup`. Setup rebuilds and
upgrades the rules program. If the new version stores the organization
differently (the time lock and the spending limit did), setup says so, makes new wallets, and the
console asks you to create the organization again. Test coins in the old
wallets stay there and the new console cannot reach them, so before updating,
pay out any you want to keep. Setup puts fresh devnet SOL in the new Solana
wallet.

## Tests

```sh
npm run test:program   # the rules program: 49 offline tests, including one per rule flow, the time lock, the spending limit, limits for one person and limits in dollars
npm test               # shared code: the exact bytes each network signs
npm run test:devnet    # end to end on devnet, needs setup and `npm run start -w @treasury/server`
```

The devnet test creates an organization (or reuses it), sets the rules with a
1-minute time lock, sends an allowed payment, approves a held one with a
simulated passkey and checks it waits out the lock before it is sent, cancels
one during its wait, runs into an hourly spending limit, checks that one person's limits leave the other person alone, checks a blocked one, sets limits in dollars and runs into them with Pyth's live SOL price, and checks the history. Solana always runs. The same allowed, held and blocked payments also run on
Ethereum and Bitcoin when the treasury holds enough faucet coins there
(about 0.014 ETH and 0.00017 BTC), and are skipped otherwise.

## How it fits together

```
browser console ──┐                       ┌── rules program (Solana devnet)
                  ├── backend (this computer) ──┤
phone (passkey) ──┘                       └── ika devnet pre-alpha ── Sepolia / testnet4 / devnet
```

- `programs/treasury-rules`: the rules program. It keeps members, rules and
  approved recipients, decides each payment, records approvals, and only then
  issues the signing approvals ika checks. It builds the exact transfer to be
  signed from the approved payment, and ika signs only that transfer.
- `packages/core`: shared code. `rules.ts` is the one interface every screen
  uses. `program.ts` talks to the rules program; `chains/` builds each
  network's transfer.
- `apps/server`: the backend. It pays network fees, asks ika to sign payments
  the rules have cleared, and sends them. It never signs as a member.
- `apps/web`: the console and the phone pages. `src/rules.ts` is the console's
  implementation of the interface.
- `scripts/setup.ts`: the setup script.

## Limits of this prototype

- Not secure: the ika pre-alpha can sign anything, the backend holds the test
  keys, and whoever holds the backend's key can replace the rules program.
- One organization per setup; each wallet can belong to one organization.
- Native coins only (SOL, ETH, BTC). Limits are in coin units or in dollars;
  dollar limits depend on one price source (see Limits in dollars).
- Bitcoin payments use at most four of the wallet's coins.
- An Ethereum transfer that the network puts in a block and rejects shows as
  failed, with a link to it. The coins stay in the treasury; the network keeps
  the fee. A Bitcoin payment shows as sent once the network accepts it,
  before it is in a block.
- Network fees are capped (0.005 ETH, 50,000 satoshis); while fees are higher,
  payment requests on that network are refused.
