# Changelog

Before 1.0 any version may change how it behaves. Stage a theft on a test network after every upgrade.

## 0.2.0

Made more like what banks, payment companies and big custody services run: limits at the signer, a second pair of eyes that shares nothing with the first, drills, and following the money.

### Before you upgrade from 0.1.0

- Upgrade at a moment when no transaction of your wallets is waiting to be mined. One that was signed by 0.1.0 and arrives more than an hour later would count as a theft.
- `open()` is asynchronous now, and refuses while `wallets()` still gives a robbed wallet. Replace the keys and give the old wallets as `old()`, or say `{ sameKeys: true }`.
- If 0.1.0 has shut everything because of a theft, replace the keys before you open: it didn't write down which wallets were robbed, so 0.2.0 can't hold you back.
- An authorization that would be good for more than a day isn't signed any more. Set `maxValid` if yours are.
- It asks a node `eth_call`, `eth_getCode` and `eth_getTransactionCount` for blocks up to a minute old. If yours can't, say `books: false`.
- If these keys also sign transactions somewhere else, without this signer, say `sends: true`, or those count as thefts now.
- If a wallet is signed over to a contract (EIP-7702) on purpose, say `contracts: true`.
- The directory of the latch has to be writable, and a file mounted alone is refused at the start: mount its directory.
- `tell` gets new kinds: `brake`, `moved`, `robbed`, `still-shut`, `version`, and with a watcher outside `silent`, `speaks-again` and `older`, and `setup` when something about the setup leaves you unprotected. Send `silent`, `blind` and `setup` to a phone.
- Names that don't exist in `limits`, and a missing `tell`, are refused at the start.

The database is brought up to date by itself. 0.1.0 can still read it afterwards.

### New

- **Brakes** at the signer: one payment, an hour, a day, each wallet, new addresses, signatures a minute.
- **A watcher outside** (`selflatch/outside`), on Node or as a Cloudflare Worker, with orders only a person can give.
- **It looks at the wallets themselves:** signed over to a contract, more transactions than in the list, a balance that fell without a reason.
- **Decoys, a canary,** and a daily look at one of your own payments as if it were a thief's.
- **It follows the stolen money** and says where it went.
- **A phone** (`selflatch/phone`): ntfy, Pushover, or a webhook of your own.
- `maxBlind`, `maxValid`, `old`, `restored`, `version`.
- `selflatch/store` for other SQLite databases, and it runs without Node.
- It says when it was put in wrongly: another network, no token at that address, a second node that doesn't know your payments, a service that is only woken now and then, signing for wallets or tokens nobody watches.

### Better

- A node that stands still, runs ahead, or gives a wrong number once no longer confuses it.
- On a full disk it goes on looking, and a theft still stops the process.
- A round that hangs is given up after 15 minutes, a recovery that hangs is told after five.
- What others can bring about again and again is told a few times an hour, not each time.
- The file of the latch can be read by other users of the machine, and a service that can't read it counts as stopped.
- A latch that is a link is followed, and several processes can open the same store at once.

## 0.1.0

The first one: the list, the watch over the chain, the latch, the recovery.
