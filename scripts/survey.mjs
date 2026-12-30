export const BLOCKERS = {
  first_users: 'Getting the first users',
  first_payment: 'Getting the first payment',
  store_review: 'A store or plugin review rejected it',
  payment_access: 'Payment or account access faults',
  quality: 'Quality or reliability of the results',
  nothing: 'Nothing blocks it',
};

const FORM_CONSENT = /^\s*- \[x\] /im;

function formSection(body, heading) {
  const start = body.indexOf(`### ${heading}`);
  if (start === -1) return '';
  const section = body.slice(start + heading.length + 4);
  const end = section.search(/\n### /);
  return (end === -1 ? section : section.slice(0, end)).trim();
}

function submittedJson(body) {
  const fenced = body.match(/```(?:json)?\s*\n([\s\S]*?)```/i);
  try {
    const parsed = JSON.parse((fenced ? fenced[1] : body).trim());
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export const BLOCKER_QUESTION = 'What blocks this project now?';
export const CONSENT_QUESTION = 'One free test';

export function surveyAnswer(body) {
  const text = String(body ?? '').replaceAll('\r', '');
  const json = submittedJson(text);
  const label = formSection(text, BLOCKER_QUESTION);
  const fromForm = Object.keys(BLOCKERS).find((key) => BLOCKERS[key] === label);
  const blocker = Object.hasOwn(BLOCKERS, json.blocker ?? '') ? json.blocker : fromForm ?? null;
  const followUp = json.follow_up_ok === true || FORM_CONSENT.test(formSection(text, CONSENT_QUESTION));
  return { blocker, followUp };
}

const accepted = (issue) => issue.state_reason === 'completed' && /^\s*\[register\]/i.test(issue.title);

export function tallySurvey(issues) {
  const registrations = issues.filter((issue) => !issue.pull_request && accepted(issue));
  const accounts = {};
  let answered = 0;
  for (const issue of registrations) {
    const { blocker, followUp } = surveyAnswer(issue.body);
    if (!blocker) continue;
    answered += 1;
    accounts[blocker] ??= { all: new Set(), consented: new Set() };
    accounts[blocker].all.add(issue.user.login);
    if (followUp) accounts[blocker].consented.add(issue.user.login);
  }
  return {
    registrations: registrations.length,
    answered,
    blockers: Object.keys(BLOCKERS).map((key) => ({
      blocker: key, accounts: accounts[key]?.all.size ?? 0, consented: accounts[key]?.consented.size ?? 0,
    })),
  };
}
