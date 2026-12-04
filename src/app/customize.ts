/**
 * The form a bundle's customizations are asked through.
 *
 * A bundle may carry an `icp_customize.yaml`: what whoever deploys it should be
 * asked for, and where each answer goes. The library turns that file into
 * questions, each naming the kind of input that can ask for it; this turns the
 * questions into fields, reads the fields back as answers, and marks the ones
 * the library could not read as what was asked for. What an answer *means* — a
 * `nat32`, a principal, a variant case — is the library's to decide, so nothing
 * here parses a value: a field hands over what was typed.
 */

import type { CustomizeAnswer, CustomizeProblem, CustomizeQuestion } from '../lib'

/** What a `candid` field shows as an example of the syntax it takes. */
const CANDID_PLACEHOLDER = 'a Candid value, e.g. record { name = "x"; tags = vec { "a" } }'

/**
 * The fields for `questions`, in their order. Each field's control carries its
 * question's position as `data-question`, which is how the answers are read
 * back and how a problem finds the field it is about.
 */
export function questionsHtml(questions: readonly CustomizeQuestion[]): string {
  return questions.map(fieldHtml).join('')
}

function fieldHtml(question: CustomizeQuestion, index: number): string {
  const id = `customize-${index}`
  const optional = question.optional ? ' <span class="muted">— optional</span>' : ''
  return `
    <label class="field" for="${id}">
      <span>${escapeHtml(question.description)}${optional}</span>
      ${controlHtml(question, index, id)}
      <span class="problem error" data-problem="${index}" hidden></span>
      <span class="hint">${hintHtml(question)}</span>
    </label>`
}

function controlHtml(question: CustomizeQuestion, index: number, id: string): string {
  const attributes = `id="${id}" data-question="${index}" spellcheck="false" autocomplete="off"`
  const { input } = question
  switch (input.kind) {
    case 'bool':
      return selectHtml(attributes, ['true', 'false'], question.optional)
    case 'choice':
      return selectHtml(attributes, input.options, question.optional)
    case 'candid':
      return `<textarea ${attributes} rows="3" placeholder="${escapeHtml(CANDID_PLACEHOLDER)}"></textarea>`
    case 'number':
      return `<input type="text" inputmode="decimal" ${attributes} />`
    case 'principal':
      return `<input type="text" ${attributes} placeholder="aaaaa-aa" />`
    case 'text':
      return `<input type="text" ${attributes} />`
  }
}

/**
 * A list to choose from. It opens on an entry that is not an answer, so that a
 * choice is something the user made rather than whichever case came first.
 */
function selectHtml(attributes: string, options: readonly string[], optional: boolean): string {
  const blank = optional ? 'leave unset' : 'choose…'
  return `<select ${attributes}>
      <option value="">${blank}</option>
      ${options.map((option) => `<option value="${escapeHtml(option)}">${escapeHtml(option)}</option>`).join('')}
    </select>`
}

/** Where the answer goes and what it has to be, under the field. */
function hintHtml(question: CustomizeQuestion): string {
  const many = question.canisters.includes(',')
  return `For ${many ? 'canisters' : 'canister'} <code>${escapeHtml(question.canisters)}</code>, as
    <code>${escapeHtml(question.candidType)}</code>.`
}

/**
 * The answers as the fields under `container` hold them, one per question. An
 * empty field is no answer — an optional question is left unset by it, and a
 * required one is reported by the library as needing a value — except where
 * the question asks for text and has to be answered: there the empty string is
 * a value like any other, and the only way to give it.
 */
export function readAnswers(
  container: ParentNode,
  questions: readonly CustomizeQuestion[],
): CustomizeAnswer[] {
  return questions.map((question, index) => {
    const control = container.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      `[data-question="${index}"]`,
    )
    const value = control?.value ?? ''
    if (value.trim() !== '') return value
    return question.input.kind === 'text' && !question.optional ? '' : null
  })
}

/**
 * Marks the fields `problems` are about and says why under each, clearing what
 * an earlier check left. Returns the problems that are about no one field, for
 * the caller to show beside the form.
 */
export function showProblems(container: ParentNode, problems: readonly CustomizeProblem[]): string[] {
  for (const control of container.querySelectorAll<HTMLElement>('[data-question]')) {
    control.classList.remove('invalid')
  }
  for (const note of container.querySelectorAll<HTMLElement>('[data-problem]')) {
    note.hidden = true
    note.textContent = ''
  }

  const general: string[] = []
  let first: HTMLElement | undefined
  for (const problem of problems) {
    const control =
      problem.question === undefined
        ? null
        : container.querySelector<HTMLElement>(`[data-question="${problem.question}"]`)
    const note = container.querySelector<HTMLElement>(`[data-problem="${problem.question}"]`)
    if (!control || !note) {
      general.push(problem.message)
      continue
    }
    control.classList.add('invalid')
    note.textContent = problem.message
    note.hidden = false
    first ??= control
  }
  first?.focus()
  return general
}

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  )
}
