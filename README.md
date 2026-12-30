# Crispr Rental

One place where members of a student club rent a website, a Linux machine or a private game room, and pay with club tokens instead of money.

![The page "Plans" on a laptop and one rented Linux machine on a phone, with simulated platforms](docs/rentals.png)

This is the **core**: it knows the plans, the tokens and the life of every rental. The machines themselves run elsewhere. It asks "platforms" over a small HTTP interface to start or stop them, and never runs a student's code itself.

Built with TypeScript, Fastify and PostgreSQL. No JavaScript in the browser.

## Try it on a laptop

You need Node 22, and Podman or Docker for a throwaway database.

```sh
npm ci
npm run demo          # then open http://localhost:18400
```

The demo has a stand-in login, simulated tokens and simulated platforms. Choose "Student", rent a machine, stop it and see what it cost. "Admin" shows the kill switches, reports and prices; "Admin without a second factor" is refused. Stop with Ctrl+C, then `dev/test-pg.sh stop`.

## How it works

- **Paying for one period at a time.** The tokens of an hour or a day are reserved when it begins and charged when it ends, only for the part that was used. Whoever stops early pays less. If a machine cannot start, nothing is charged.
- **When the tokens run out:** a warning, some time to react, then a stop. The data is kept for 14 days, with reminders 3 days and 1 day before it is deleted.
- **Nothing is paid twice.** Every step is written to the database before it is carried out and has its own key, so it can be repeated after a crash. The ledger, a platform or the message broker may be down; the work goes on when they are back.
- **A lost machine is never replaced by an empty one.** If a platform no longer has it, the member and the admins are told.
- **Limits per member** for running rentals, CPU, memory and storage.
- **Admins** can stop one rental, one member, one platform or everything, also while a platform is down, and name people who may test a paused platform. That needs a second factor, and every step is in a log.
- **Push to deploy:** a signed message from a Forgejo server builds exactly the pushed commit.
- **Strict outside development.** The app refuses to start at a real address with a stand-in login, simulated tokens, plain HTTP, or a domain for student sites that is also its own.

### How a platform is connected

A platform is a separate program that answers these calls with JSON. The core sends a short-lived bearer token (audience `urn:crisper:rental`, scope `rental:backend`).

| Call | What it does |
|---|---|
| `PUT /v1/rentals/{id}` | Create or change it, body `{"owner_sub", "plan", "spec"}`. Repeating the call is harmless. |
| `GET /v1/rentals/{id}` | `{"state", "endpoints", "message"}`, state `pending`, `running`, `suspended`, `failed` or `deleted` |
| `POST /v1/rentals/{id}/suspend`, `.../resume` | Stop and keep the data, start again |
| `DELETE /v1/rentals/{id}` | Delete it with its data |
| `GET /v1/images` | Only for Linux machines, may be missing: `{"items": [{"id", "name", "note"}]}`, the systems the form offers |
| `GET /v1/usage?since=...` | `{"until", "items": [{"rental_id", "seconds_running", ...}]}`, what the bill is made from |

Some platforms offer more (logs, builds, restart, exports). [`src/backends/types.ts`](src/backends/types.ts) has all operations, [`src/backends/stub.ts`](src/backends/stub.ts) is a simulated platform.

### Events

If a RabbitMQ is connected, the core sends `rental.lifecycle_changed` and listens to `rental.state_changed` (a platform reports news) and `user.deleted` (delete everything of this person). The formats are in [`test/schemas`](test/schemas). The app needs no right to create anything on the broker.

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
- Exports of data need object storage. They have not been tested with a real machine and are off by default.
- Many real machines at the same time have not been tried.

How to install and run it: [`RUNBOOK.txt`](RUNBOOK.txt). How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. The club wants to give students a place to run their own sites and machines without anyone paying money or taking everything for themselves. This part shares it out fairly: tokens, limits, an end date for every rental, and a switch for admins when something goes wrong.

## Licence

[MIT](LICENSE), with two exceptions: the logo belongs to the student club CRISPR and is not under MIT, and the font Montserrat keeps its own licence, the SIL Open Font License. See [NOTICE](NOTICE).
