# Notice board

An example of a project that asks whoever deploys it how it should be set up. It is one
canister — a board that holds a few notes — and an
[`icp_customize.yaml`](./icp_customize.yaml) declaring three things to ask for. Each answer
reaches the canister a different way:

| Asked for | Declared as | How it reaches the canister |
|---|---|---|
| What the board is called | `title`, a `text`, targeting `field_path: ".title"` | substituted into the `title` field of the **init arg** |
| How many notes it holds | `capacity`, a `nat32`, targeting `field_path: ".capacity"` | substituted into the `capacity` field of the **init arg** |
| An announcement | `announcement`, a `text`, targeting `env: ANNOUNCEMENT` | set as an **environment variable** in the canister's settings |

and all three then reach its **sync step**, which seeds the board according to them.

```
notice-board/
├── icp.yaml              the canister, its init args as written, its sync step
├── icp_customize.yaml    what to ask, and where each answer goes
├── mops.toml             the Motoko toolchain and the canister's entry point
├── src/                  the canister
└── sync/
    ├── seed.js           the sync step: reads the customizations back, seeds the board
    └── notes.json        the notes it seeds from
```

## The three places a customization lands

**The init arg.** The canister is an actor class taking `{ title : Text; capacity : Nat32 }`,
and [`icp.yaml`](./icp.yaml) declares the value it is installed with:

```yaml
init_args: '(record { title = "Notice board"; capacity = 3 : nat32 })'
```

A variable targets a field of that value by path — `.title` is the `title` field of the
first argument — and says which Candid type to ask for it at. The answer replaces the field
and nothing else, so the manifest's value is both the default for a deployment that asks
nothing and the shape the answers are put into. The field has to be there to be replaced.

**The environment variable.** `env: ANNOUNCEMENT` sets a variable in the canister's settings,
laid over whatever the manifest declares under `environment_variables`. The canister reads
it with `Runtime.envVar` as it is installed or upgraded ([`src/main.mo`](./src/main.mo)); a
deployment applies settings before it installs, so the value just answered is the one read.

**The sync step.** A variable cannot target a sync step: a customization is an init arg or an
environment variable. What a step can do is ask the canister what it was customized with.
[`sync/seed.js`](./sync/seed.js), run by the
[icp-js sync plugin](https://github.com/dfinity/icp-cli-quickjs-plugin), calls the board's
`config` method, then seeds it with a first note written from the customized title and
announcement, followed by as many of the notes in `notes.json` as the customized capacity
leaves room for. The customization reaches the step through the canister, which also means
the step sees exactly what the canister got.

## Deploying it with the bundle deployer

Customization files are new in icp-cli: bundling one needs an `icp` built from
[dfinity/icp-cli#903](https://github.com/dfinity/icp-cli/pull/903) until that is released.
With it, and [`mops`](https://mops.one/docs/install) and
[`ic-wasm`](https://github.com/dfinity/ic-wasm) on the path:

```bash
icp project bundle -o notice-board.icp
```

Drop `notice-board.icp` onto the bundle deployer. Under the application name it shows a
**Customize** section with a field per variable — two text fields and a number — and deploys
with what you type. Answer `Kitchen board`, `4` and `The fridge is being replaced`, and:

```bash
icp canister call <the board's id> show '()'
```

```
(
  record {
    notes = vec {
      record { "text" = "The fridge is being replaced"; author = "Kitchen board" };
      record { "text" = "Stand-up moves to 10:00 from Monday."; author = "Ada" };
      record { "text" = "The coffee machine is fixed."; author = "Grace" };
      record { "text" = "Bring your own mug on Friday."; author = "Linus" };
    };
    config = record {
      title = "Kitchen board";
      announcement = opt "The fridge is being replaced";
      capacity = 4 : nat32;
    };
  },
)
```

The title and capacity came in through the init arg, the announcement through the
environment variable, and the four notes — of the six there were to seed — are the sync
step acting on both.

## Deploying it with icp-cli

The same file drives the command line, with the same build of `icp`:

```bash
icp network start -d
icp deploy --customize
```

asks the three questions on the terminal before it builds anything. Without `--customize`
the file is inert and the board deploys as [`icp.yaml`](./icp.yaml) wrote it: called
"Notice board", holding three notes, with no announcement.
