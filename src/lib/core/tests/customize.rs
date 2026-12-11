//! A bundle's customizations: what it asks, and what answers become.
//!
//! Reading `icp_customize.yaml` and substituting an answer into init args are
//! `icp-project`'s business and are tested there. What is tested here is what
//! this crate puts between that and a form: the kind of input each Candid type
//! is asked for with, what was typed read back as a value of that type, and
//! every way that can go wrong reported against the field it went wrong in —
//! before anything is deployed.

#[allow(dead_code)]
mod support;

use futures::executor::block_on;
use icp_bundle_deployer_core::{
    bundle::{BundleErrorKind, LoadedBundle, load_bundle, sha256_hex},
    customize::{Input, Problem, Question, questions, resolve},
};
use indoc::{formatdoc, indoc};
use support::{file, tar};

const WASM: &[u8] = &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

/// A bundle with one canister, `app`, installed with `init_args`, carrying
/// `customize` as its customizations file.
fn bundle(init_args: &str, customize: &str) -> Vec<u8> {
    let manifest = formatdoc! {"
        canisters:
        - name: app
          init_args: '{init_args}'
          settings:
            environment_variables:
              KEPT: as-written
          build:
            steps:
            - type: pre-built
              path: canisters/app.wasm
              sha256: {digest}
    ", digest = sha256_hex(WASM)};
    tar(vec![
        file("icp.yaml", manifest),
        file("icp_customize.yaml", customize),
        file("canisters/app.wasm", WASM),
    ])
}

fn load(init_args: &str, customize: &str) -> LoadedBundle {
    block_on(load_bundle(&bundle(init_args, customize))).expect("the bundle is well-formed")
}

fn refusal(init_args: &str, customize: &str) -> String {
    let error = block_on(load_bundle(&bundle(init_args, customize)))
        .err()
        .expect("the bundle should be refused");
    assert_eq!(error.kind, BundleErrorKind::Manifest);
    error.message
}

fn asked(bundle: &LoadedBundle) -> Vec<Question> {
    questions(bundle.customize.as_ref(), &bundle.project, "local").unwrap()
}

fn answer(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// Every type a plain input can ask for, an optional one, and one only Candid
/// syntax can spell.
const EVERY_KIND: &str = indoc! {r#"
    variables:
    - name: title
      description: Title
      type: text
      targets:
      - canister: app
        field_path: ".title"
    - name: capacity
      description: Capacity
      type: nat8
      targets:
      - canister: app
        field_path: ".capacity"
    - name: open_to_anyone
      description: Open to anyone
      type: bool
      targets:
      - canister: app
        field_path: ".open"
    - name: owner
      description: Owner
      type: principal
      targets:
      - canister: app
        field_path: ".owner"
    - name: theme
      description: Theme
      type: "variant { light; dark }"
      targets:
      - canister: app
        field_path: ".theme"
    - name: motto
      description: Motto
      type: opt text
      targets:
      - canister: app
        field_path: ".motto"
    - name: tags
      description: Tags
      type: vec text
      targets:
      - canister: app
        field_path: ".tags"
    - name: announcement
      description: Announcement
      targets:
      - canister: app
        env: ANNOUNCEMENT
"#};

const EVERY_KIND_ARGS: &str = r#"(record { title = "t"; capacity = 1 : nat8; open = false; owner = principal "aaaaa-aa"; theme = variant { light }; motto = null; tags = vec {} })"#;

#[test]
fn a_bundle_without_the_file_asks_nothing() {
    let manifest = formatdoc! {"
        canisters:
        - name: app
          build:
            steps:
            - type: pre-built
              path: canisters/app.wasm
              sha256: {}
    ", sha256_hex(WASM)};
    let bundle = block_on(load_bundle(&tar(vec![
        file("icp.yaml", manifest),
        file("canisters/app.wasm", WASM),
    ])))
    .unwrap();

    assert!(bundle.customize.is_none());
    assert_eq!(asked(&bundle), []);
    let customizations = resolve(None, &bundle.project, "local", &[]).unwrap();
    assert!(customizations.init_args.is_empty() && customizations.env_vars.is_empty());
}

#[test]
fn each_variable_is_asked_with_the_input_its_type_calls_for() {
    let bundle = load(EVERY_KIND_ARGS, EVERY_KIND);
    let asked = asked(&bundle);

    let shape: Vec<(&str, &str, &Input, bool)> = asked
        .iter()
        .map(|q| {
            (
                q.description.as_str(),
                q.candid_type.as_str(),
                &q.input,
                q.optional,
            )
        })
        .collect();
    let choice = Input::Choice {
        options: vec!["dark".to_owned(), "light".to_owned()],
    };
    assert_eq!(
        shape,
        [
            ("Title", "text", &Input::Text, false),
            ("Capacity", "nat8", &Input::Number, false),
            ("Open to anyone", "bool", &Input::Bool, false),
            ("Owner", "principal", &Input::Principal, false),
            // The choices in alphabetical order: Candid does not keep the
            // order the cases were written in.
            ("Theme", "variant { dark; light }", &choice, false),
            // An `opt` of something a plain input asks for is that input,
            // and may be left empty.
            ("Motto", "opt text", &Input::Text, true),
            // Anything else is typed as Candid.
            ("Tags", "vec text", &Input::Candid, false),
            // An environment variable's value is text.
            ("Announcement", "text", &Input::Text, false),
        ]
    );
    let names: Vec<&str> = asked.iter().map(|q| q.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "title",
            "capacity",
            "open_to_anyone",
            "owner",
            "theme",
            "motto",
            "tags",
            "announcement"
        ]
    );
}

/// A variable is asked once however many places it is written to, and the one
/// answer reaches each of them: typed in the init args, as its digits in the
/// environment variable.
#[test]
fn one_answer_is_written_to_every_target_of_its_variable() {
    let bundle = load(
        "(record { capacity = 1 : nat8 })",
        indoc! {r#"
            variables:
            - name: capacity
              description: Capacity
              type: nat8
              targets:
              - canister: app
                field_path: ".capacity"
              - canister: app
                env: CAPACITY
        "#},
    );
    let asked = asked(&bundle);
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].input, Input::Number);

    let customizations = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[answer("200")],
    )
    .unwrap();
    assert_eq!(
        customizations.init_args["app"].to_string(),
        "(record { capacity = 200 : nat8 })"
    );
    assert_eq!(
        customizations.env_vars["app"],
        [("CAPACITY".to_owned(), "200".to_owned())].into()
    );
}

#[test]
fn answers_are_read_as_what_was_asked_for_and_put_where_the_file_says() {
    let bundle = load(EVERY_KIND_ARGS, EVERY_KIND);
    let customizations = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[
            // Taken as typed: no quotes to write, none to escape.
            answer(r#"The "main" board"#),
            answer("200"),
            answer("true"),
            answer("2vxsx-fae"),
            answer("dark"),
            // Left empty.
            None,
            answer(r#"vec { "a"; "b" }"#),
            answer("Back at 2"),
        ],
    )
    .unwrap();

    // Every answer sits in the field its variable targets, at the type it was
    // asked for — which is what the canister is installed with.
    let args = &customizations.init_args["app"];
    let printed = args.to_string();
    for field in [
        r#"title = "The \"main\" board";"#,
        "capacity = 200 : nat8;",
        "open = true;",
        r#"owner = principal "2vxsx-fae";"#,
        "theme = variant { dark };",
        "motto = null;",
        r#"tags = vec { "a"; "b" };"#,
    ] {
        assert!(printed.contains(field), "no `{field}` in {printed}");
    }
    args.to_bytes().expect("the customized args encode");

    assert_eq!(
        customizations.env_vars["app"],
        [("ANNOUNCEMENT".to_owned(), "Back at 2".to_owned())].into()
    );
}

#[test]
fn an_answered_optional_is_wrapped_in_its_opt() {
    let bundle = load(
        "(record { motto = null })",
        indoc! {r#"
            variables:
            - name: motto
              description: Motto
              type: opt text
              targets:
              - canister: app
                field_path: ".motto"
        "#},
    );
    let customizations = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[answer("Onwards")],
    )
    .unwrap();
    assert_eq!(
        customizations.init_args["app"].to_string(),
        r#"(record { motto = opt "Onwards" })"#
    );
}

#[test]
fn every_answer_that_cannot_be_read_is_reported_against_its_question() {
    let bundle = load(EVERY_KIND_ARGS, EVERY_KIND);
    let problems = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[
            // Required, and left empty.
            None,
            // A number, but not one a nat8 holds.
            answer("300"),
            answer("yes"),
            answer("not-a-principal"),
            answer("sepia"),
            None,
            // Candid, but of another type.
            answer("42"),
            answer("fine"),
        ],
    )
    .unwrap_err();

    let at: Vec<Option<usize>> = problems.iter().map(|p| p.question).collect();
    assert_eq!(
        at,
        [Some(0), Some(1), Some(2), Some(3), Some(4), Some(6)],
        "{problems:#?}"
    );
    assert_eq!(problems[0].message, "This needs a value.");
    assert!(problems[1].message.contains("nat8"), "{problems:#?}");
    assert!(problems[4].message.contains("dark, light"), "{problems:#?}");
}

#[test]
fn a_number_is_digits_not_any_candid_that_happens_to_parse() {
    let bundle = load(
        "(record { capacity = 1 : nat8 })",
        indoc! {r#"
            variables:
            - name: capacity
              description: Capacity
              type: nat8
              targets:
              - canister: app
                field_path: ".capacity"
        "#},
    );
    for wrong in ["", "five", r#""5""#, "record { 5 }"] {
        let problems = resolve(
            bundle.customize.as_ref(),
            &bundle.project,
            "local",
            &[answer(wrong)],
        )
        .unwrap_err();
        assert_eq!(problems.len(), 1, "{wrong:?}: {problems:#?}");
        assert_eq!(problems[0].question, Some(0));
    }
}

#[test]
fn the_wrong_number_of_answers_is_refused_whole() {
    let bundle = load(EVERY_KIND_ARGS, EVERY_KIND);
    let problems = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[answer("only one")],
    )
    .unwrap_err();
    assert_eq!(
        problems,
        [Problem {
            question: None,
            message: "This bundle asks 8 questions, but 1 answer was given.".to_owned(),
        }]
    );
}

/// A field the init args do not have is only found when a value is put there.
/// It is the bundle's mistake rather than any one answer's, so it is reported
/// against none of them.
#[test]
fn a_field_the_init_args_do_not_have_is_a_problem_with_no_question() {
    let bundle = load(
        "(record { title = \"t\" })",
        indoc! {r#"
            variables:
            - name: subtitle
              description: Subtitle
              type: text
              targets:
              - canister: app
                field_path: ".subtitle"
        "#},
    );
    let problems = resolve(
        bundle.customize.as_ref(),
        &bundle.project,
        "local",
        &[answer("x")],
    )
    .unwrap_err();
    assert_eq!(problems.len(), 1);
    assert_eq!(problems[0].question, None);
    assert!(
        problems[0].message.contains("subtitle"),
        "{}",
        problems[0].message
    );
}

#[test]
fn a_file_that_cannot_be_honoured_refuses_the_bundle() {
    // Not the shape of the file at all.
    let message = refusal("()", "variables: 3\n");
    assert!(message.contains("customizations"), "{message}");

    // A canister the bundle does not declare.
    let message = refusal(
        "()",
        indoc! {r#"
            variables:
            - name: title
              description: Title
              targets:
              - canister: backend
                env: TITLE
        "#},
    );
    assert!(message.contains("backend"), "{message}");

    // A Candid type that does not parse.
    let message = refusal(
        "(record { title = \"t\" })",
        indoc! {r#"
            variables:
            - name: title
              description: Title
              type: "recrod {}"
              targets:
              - canister: app
                field_path: ".title"
        "#},
    );
    assert!(message.contains("recrod"), "{message}");

    // A field path that is not one.
    let message = refusal(
        "(record { title = \"t\" })",
        indoc! {r#"
            variables:
            - name: title
              description: Title
              type: text
              targets:
              - canister: app
                field_path: "title"
        "#},
    );
    assert!(message.contains("field path"), "{message}");

    // A type an environment variable cannot hold as text.
    let message = refusal(
        "()",
        indoc! {r#"
            variables:
            - name: tags
              description: Tags
              type: vec text
              targets:
              - canister: app
                env: TAGS
        "#},
    );
    assert!(message.contains("tags"), "{message}");

    // Two variables written to the one place.
    let message = refusal(
        "()",
        indoc! {r#"
            variables:
            - name: first
              description: First
              targets:
              - canister: app
                env: SHARED
            - name: second
              description: Second
              targets:
              - canister: app
                env: SHARED
        "#},
    );
    assert!(message.contains("SHARED"), "{message}");
}
