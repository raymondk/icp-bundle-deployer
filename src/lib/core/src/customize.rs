//! What a bundle asks of whoever deploys it.
//!
//! A bundle may carry an `icp_customize.yaml` beside its manifest: a list of
//! variables, each one a name, a question, the type its answer is a value of,
//! and every place that one answer is written — a field of the init args a
//! canister is installed with, or one of its environment variables. `icp deploy --customize` asks the questions
//! on a terminal; this deployer has a page, so it hands the questions out as
//! data, takes the answers back as text, and leaves the asking to a form.
//!
//! The file is read, and every question settled on, by
//! `icp_project::operations::customize` — the code icp-cli runs — and the
//! answers are applied by the deploy operation itself. What is added here is
//! the two translations a form needs: a Candid type into the kind of input
//! that can ask for it, and what was typed into a value of that type.

use std::collections::HashMap;

use candid::{
    IDLValue, Principal,
    types::{
        Label, Type, TypeEnv, TypeInner,
        value::{IDLField, VariantValue},
    },
};
use icp_project::{
    CanisterArgs, Project,
    error::flatten,
    operations::customize::{
        CUSTOMIZE_FILE, Customizations, CustomizeManifest, CustomizePlan, CustomizePrompt,
        InitArgsSource, load_customize_manifest, plan_customizations, validate_canister_refs,
    },
    prelude::*,
};
use serde::Serialize;

use crate::files::{BundleFiles, ROOT};

/// One thing the bundle asks for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    /// The variable's name, as the file spells it.
    pub name: String,
    /// What the file says to ask for.
    pub description: String,
    /// The Candid type the answer is a value of.
    pub candid_type: String,
    /// The kind of input that can ask for a value of that type.
    pub input: Input,
    /// Whether the question may go unanswered: its type is an `opt`, and no
    /// answer is the absent value.
    pub optional: bool,
}

/// How a form asks for a value. Each kind says how the answer is to be typed,
/// which is also how [`resolve`] reads it back.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Input {
    /// Any text, taken as it is typed — no quotes, no escapes.
    Text,
    /// A number, in digits. What range and whether a fraction is allowed
    /// follow from the Candid type.
    Number,
    /// `true` or `false`.
    Bool,
    /// A principal in its textual form.
    Principal,
    /// One of the cases of a variant none of whose cases carries a value.
    Choice { options: Vec<String> },
    /// Anything else — a record, a vector, a variant with payloads — typed as
    /// a Candid value, the way `icp canister call` takes one.
    Candid,
}

/// An answer as a form collects it: what was typed, or nothing.
pub type Answer = Option<String>;

/// Why the answers cannot be deployed with.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// The question whose answer is at fault, by its position, when it is one
    /// answer's fault.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<usize>,
    pub message: String,
}

impl Problem {
    fn general(message: impl Into<String>) -> Self {
        Self {
            question: None,
            message: message.into(),
        }
    }
}

/// Read the bundle's customizations file, if it carries one, and hold it to
/// everything that can be checked before anyone is asked anything: that it
/// parses, that every canister it names is one the bundle declares, and that in
/// each environment its variables can be turned into questions — a Candid type
/// that does not parse, one with no spelling as text bound for an environment
/// variable, or init args in a format no field can be substituted into are all
/// refused here, while the bundle is
/// still bytes in a tab.
pub async fn load(
    files: &BundleFiles,
    project: &Project,
) -> Result<Option<CustomizeManifest>, String> {
    let root = Path::new(ROOT);
    let Some(manifest) = load_customize_manifest(files, root)
        .await
        .map_err(|e| flatten(&e))?
    else {
        return Ok(None);
    };

    let canisters: Vec<&str> = project.canisters.keys().map(String::as_str).collect();
    validate_canister_refs(&manifest, &canisters, &root.join(CUSTOMIZE_FILE))
        .map_err(|e| flatten(&e))?;

    let mut environments: Vec<&String> = project.environments.keys().collect();
    environments.sort();
    for environment in environments {
        plan(&manifest, project, environment)?;
    }

    Ok(Some(manifest))
}

/// Settle on the questions a deployment to `environment` is to be asked.
///
/// Scoped the way the deployment is: a variable is asked about only if one of
/// its targets' canisters is in the environment, and a field is substituted into the
/// init args that environment installs with.
fn plan(
    manifest: &CustomizeManifest,
    project: &Project,
    environment: &str,
) -> Result<CustomizePlan, String> {
    let (names, init_args): (Vec<String>, HashMap<String, Option<CanisterArgs>>) =
        match project.environments.get(environment) {
            Some(env) => (
                env.canisters.keys().cloned().collect(),
                env.canisters
                    .iter()
                    .map(|(name, (_, canister))| (name.clone(), canister.init_args.clone()))
                    .collect(),
            ),
            // Deploying to an environment the bundle does not have is refused by
            // the deployment itself; there is nothing to ask about here.
            None => Default::default(),
        };

    plan_customizations(
        manifest,
        &names,
        InitArgsSource::Manifest(&init_args),
        &Path::new(ROOT).join(CUSTOMIZE_FILE),
    )
    .map_err(|e| flatten(&e))
}

/// The questions a deployment to `environment` is asked, in the order the file
/// lists them. Empty for a bundle that asks nothing.
pub fn questions(
    manifest: Option<&CustomizeManifest>,
    project: &Project,
    environment: &str,
) -> Result<Vec<Question>, String> {
    let Some(manifest) = manifest else {
        return Ok(Vec::new());
    };
    let plan = plan(manifest, project, environment)?;
    Ok(plan.prompts().iter().map(question).collect())
}

fn question(prompt: &CustomizePrompt) -> Question {
    let (input, optional) = input_for(&prompt.type_env, &prompt.ty);
    Question {
        name: prompt.name.clone(),
        description: prompt.description.clone(),
        candid_type: prompt.ty.to_string(),
        input,
        optional,
    }
}

/// The input that asks for a value of `ty`, and whether it may be left empty.
///
/// An `opt` of something a plain input can ask for is that input, optional. An
/// `opt` of anything else is typed as Candid like the rest, `null` included, so
/// it is not optional in the form's sense: there is a value to type either way.
fn input_for(env: &TypeEnv, ty: &Type) -> (Input, bool) {
    let ty = resolved(env, ty);
    if let TypeInner::Opt(inner) = ty.as_ref()
        && let Some(input) = plain_input(env, inner)
    {
        return (input, true);
    }
    (plain_input(env, &ty).unwrap_or(Input::Candid), false)
}

/// The input for a type that needs no Candid syntax to type a value of.
fn plain_input(env: &TypeEnv, ty: &Type) -> Option<Input> {
    match resolved(env, ty).as_ref() {
        TypeInner::Text => Some(Input::Text),
        TypeInner::Bool => Some(Input::Bool),
        TypeInner::Principal => Some(Input::Principal),
        TypeInner::Nat
        | TypeInner::Nat8
        | TypeInner::Nat16
        | TypeInner::Nat32
        | TypeInner::Nat64
        | TypeInner::Int
        | TypeInner::Int8
        | TypeInner::Int16
        | TypeInner::Int32
        | TypeInner::Int64
        | TypeInner::Float32
        | TypeInner::Float64 => Some(Input::Number),
        TypeInner::Variant(cases) if !cases.is_empty() => {
            let options: Option<Vec<String>> = cases
                .iter()
                .map(|case| match (&*case.id, resolved(env, &case.ty).as_ref()) {
                    (Label::Named(name), TypeInner::Null) => Some(name.clone()),
                    _ => None,
                })
                .collect();
            // Candid keeps a variant's cases in the order of their hashed
            // names, not the order they were written in, which reads as no
            // order at all. Alphabetical is at least one a reader can follow.
            options.map(|mut options| {
                options.sort();
                Input::Choice { options }
            })
        }
        _ => None,
    }
}

/// A type with any name it goes by followed to what it names. One that cannot
/// be followed is left as it is, and is then asked for as Candid.
fn resolved(env: &TypeEnv, ty: &Type) -> Type {
    env.trace_type(ty).unwrap_or_else(|_| ty.clone())
}

/// Turn a form's answers into what the deploy operation applies.
///
/// `answers` holds one entry per question, in the questions' order. Every
/// answer is read before anything is reported, so a form can mark all the
/// fields that need another look at once. Nothing has been deployed when this
/// fails, and nothing is until it succeeds.
pub fn resolve(
    manifest: Option<&CustomizeManifest>,
    project: &Project,
    environment: &str,
    answers: &[Answer],
) -> Result<Customizations, Vec<Problem>> {
    let Some(manifest) = manifest else {
        return match answers {
            [] => Ok(Customizations::default()),
            _ => Err(vec![Problem::general(
                "This bundle asks for no customizations, but answers were given for some.",
            )]),
        };
    };
    let plan = plan(manifest, project, environment).map_err(|e| vec![Problem::general(e)])?;

    let prompts = plan.prompts();
    if answers.len() != prompts.len() {
        return Err(vec![Problem::general(format!(
            "This bundle asks {} question{}, but {} answer{} given.",
            prompts.len(),
            if prompts.len() == 1 { "" } else { "s" },
            answers.len(),
            if answers.len() == 1 { " was" } else { "s were" },
        ))]);
    }

    let mut values = Vec::with_capacity(prompts.len());
    let mut problems = Vec::new();
    for (index, (prompt, answer)) in prompts.iter().zip(answers).enumerate() {
        match value(prompt, answer.as_deref()) {
            Ok(value) => values.push(value),
            Err(message) => problems.push(Problem {
                question: Some(index),
                message,
            }),
        }
    }
    if !problems.is_empty() {
        return Err(problems);
    }

    // The questions are asked in order and exactly once each, which is the
    // order the values were read in.
    let mut values = values.into_iter();
    plan.resolve(|_| Ok(values.next().expect("one value was read per question")))
        .map_err(|e| vec![Problem::general(flatten(&e))])
}

/// The value one answer stands for, at the type its question asks for.
fn value(prompt: &CustomizePrompt, answer: Option<&str>) -> Result<IDLValue, String> {
    let (env, ty) = (&prompt.type_env, resolved(&prompt.type_env, &prompt.ty));
    let (input, optional) = input_for(env, &ty);

    let Some(answer) = answer else {
        return match optional {
            true => Ok(IDLValue::None),
            false => Err("This needs a value.".to_owned()),
        };
    };

    // What a plain input asks for when the question is optional is the type
    // inside the `opt`, and the answer is wrapped back up in it.
    let asked = match (optional, ty.as_ref()) {
        (true, TypeInner::Opt(inner)) => resolved(env, inner),
        _ => ty.clone(),
    };
    let value = match input {
        Input::Text => IDLValue::Text(answer.to_owned()),
        Input::Bool => match answer.trim() {
            "true" => IDLValue::Bool(true),
            "false" => IDLValue::Bool(false),
            other => return Err(format!("\"{other}\" is neither true nor false.")),
        },
        Input::Principal => {
            let text = answer.trim();
            IDLValue::Principal(
                Principal::from_text(text)
                    .map_err(|e| format!("\"{text}\" is not a principal: {e}."))?,
            )
        }
        Input::Choice { options } => {
            let chosen = answer.trim();
            if !options.iter().any(|option| option == chosen) {
                return Err(format!(
                    "\"{chosen}\" is not one of the choices: {}.",
                    options.join(", ")
                ));
            }
            // The case's index is 0 whichever case it is: the value is encoded
            // on its own, as a variant of the one case it holds, which is a
            // subtype of the variant the canister declares.
            IDLValue::Variant(VariantValue(
                Box::new(IDLField {
                    id: Label::Named(chosen.to_owned()),
                    val: IDLValue::Null,
                }),
                0,
            ))
        }
        Input::Number => {
            let text = answer.trim();
            // Candid's own number syntax and nothing more: digits, a sign, a
            // fraction, an exponent, `_` between digits. Anything else Candid
            // would read — a quoted string, a record — is not a number however
            // well it parses.
            let numeric = text
                .chars()
                .all(|c| c.is_ascii_hexdigit() || matches!(c, '+' | '-' | '.' | '_' | 'x'));
            if text.is_empty() || !numeric {
                return Err(format!("\"{text}\" is not a number."));
            }
            typed(text, env, &asked)?
        }
        Input::Candid => typed(answer, env, &asked)?,
    };

    Ok(match optional {
        true => IDLValue::Opt(Box::new(value)),
        false => value,
    })
}

/// Read `text` as a Candid value of type `ty`. Typing it is what makes a bare
/// `5` a `nat32` rather than the `int` an untyped number is encoded as, and
/// what refuses a value of some other type before it reaches a canister that
/// would trap on it.
fn typed(text: &str, env: &TypeEnv, ty: &Type) -> Result<IDLValue, String> {
    let parsed = candid_parser::parse_idl_value(text)
        .map_err(|e| format!("This is not a Candid value: {e}."))?;
    parsed
        .annotate_type(true, env, ty)
        .map_err(|e| format!("This is not a value of type {ty}: {e}."))
}
