# Crispr Rental

One place where members of a student club run a website, a game server or a Linux machine, and pay with club tokens instead of money.

![The page "Hosting" on a laptop and "My Rentals" on a phone, with simulated platforms](docs/rentals.png)

This is the **core**: it knows the plans, the tokens and the life of every rental. The machines themselves run elsewhere. It asks "platforms" over a small HTTP interface to start or stop them, and never runs a student's code itself.

Built with TypeScript, Fastify and PostgreSQL. Every page is made on the server and works without JavaScript; one small script adds comfort, such as the usage bars.

## Try it on a laptop

You need Node 22, and Podman or Docker for a throwaway database.

```sh
npm ci
npm run demo          # then open http://localhost:18400
```

The demo has a stand-in login, simulated tokens and simulated platforms. Choose "Student", deploy a website, start a Linux instance, pause it and delete it. "Admin" shows the kill switches, reports and prices; "Admin without a second factor" is refused. Stop with Ctrl+C, then `dev/test-pg.sh stop`.

## How it works

- **Plans by the week.** One website and one Linux instance are free for everybody. A paid week is charged when the service starts; if it cannot start, nothing is charged. On its last day it can be renewed.
- **Running hours.** A Linux instance has a number of running hours in each calendar week. It can be paused, goes to sleep when nobody uses it, and pauses by itself when the hours are used up. Nothing is deleted then.
- **A queue when everything is full.** Tokens wait until it is somebody's turn. While a server is busy, paid plans are not sold.
- **After the term:** one last copy, kept for 7 days. It can be downloaded, deleted, or put into a new week. Without object storage the data itself stays for these days.
- **Listings.** Websites and games can be shown to the whole campus, with a poster and game files, after a virus scan and a moderator's yes.
- **Nothing is paid twice.** Every step is written to the database before it is carried out and has its own key, so it can be repeated after a crash. The ledger, a platform or the message broker may be down; the work goes on when they are back.
- **A lost machine is never replaced by an empty one.** If a platform no longer has it, the member and the admins are told.
- **Limits per member** for rentals, CPU, memory and storage. Limits, plans, prices and places are data that admins change while it runs.
- **Admins** can stop one rental, one member, one platform or everything, also while a platform is down, and name people who may test a paused platform. That needs a second factor, and every step is in a log.
- **Updates from the repository.** A website can follow its branch: new commits go online by themselves, and the running version stays until the new one has started.
- **Strict outside development.** The app refuses to start at a real address with a stand-in login, simulated tokens, plain HTTP, or a domain for student sites that is also its own.

### How a platform is connected

A platform is a separate program that answers these calls with JSON. The core sends a short-lived bearer token (audience `urn:crisper:rental`, scope `rental:backend`).

| Call | What it does |
|---|---|
| `PUT /v1/rentals/{id}` | Create or change it, body `{"owner_sub", "plan", "spec"}`. Repeating the call is harmless. |
| `GET /v1/rentals/{id}` | `{"state", "endpoints", "message"}`, state `pending`, `running`, `suspended`, `failed` or `deleted` |
| `POST /v1/rentals/{id}/suspend`, `.../resume` | Stop and keep the data, start again |
| `DELETE /v1/rentals/{id}` | Delete it with its data; with `?permanent=true` its copies too |
| `POST /v1/rentals/{id}/export`, `GET .../exports/{export}` | Make a copy, ask how far it is. A new rental can be filled from it: `"restore_from"` in the `PUT` |
| `GET /v1/rentals/{id}/usage` | `{"cpu_percent", "memory_percent"}` of the plan, right now |
| `GET /v1/capacity` | `{"state": "normal" \| "busy" \| "full", "used", "total"}` |
| `GET /v1/images` | Only for Linux machines, may be missing: `{"items": [{"id", "name", "note"}]}`, the systems the form offers |
| `GET /v1/usage?since=...` | `{"until", "items": [{"rental_id", "seconds_running", ...}]}`, what the bill is made from |

The last three may be missing. Some platforms offer more (logs, builds, restart). [`src/backends/types.ts`](src/backends/types.ts) has all operations, [`src/backends/stub.ts`](src/backends/stub.ts) is a simulated platform.

### Events

If a RabbitMQ is connected, the core sends `rental.lifecycle_changed` and listens to `rental.state_changed` (a platform reports news), `user.renamed` (a new stage name) and `user.deleted` (delete everything of this person). The formats are in [`test/schemas`](test/schemas). The app needs no right to create anything on the broker.

## Tests

```sh
npm run test:all          # all tests against a real PostgreSQL, with a clock that the tests move
npm run test:broker       # against a real RabbitMQ, with only the rights the app needs
node dev/smoke.mjs        # clicks through the running demo
```

## What is not done

- It has not run for real users yet.
- The login with the ledger ("Crispr One") and the platforms are separate projects and not in this repository. Without them you see the simulation.
- In development it also ran together with the real login, ledger and Linux platform. Those tests need the other projects, so they are not here.
- Copies of data need object storage, game files also a virus scanner. Both are off by default. Uploading and scanning were tried with a real Garage and a real ClamAV; copies of a real machine or website through this app were not.
- The page for a shared Minecraft server needs a program that keeps the game accounts. It was tested only with a stand-in.
- Many real machines at the same time have not been tried.

How to install and run it: [`RUNBOOK.txt`](RUNBOOK.txt). How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. The club wants to give students a place to run their own sites and machines without anyone paying money or taking everything for themselves. This part shares it out fairly: tokens, limits, an end date for every rental, and a switch for admins when something goes wrong.

## Licence

[MIT](LICENSE), with two exceptions: the logo belongs to the student club CRISPR and is not under MIT, and the font Montserrat keeps its own licence, the SIL Open Font License. See [NOTICE](NOTICE).
