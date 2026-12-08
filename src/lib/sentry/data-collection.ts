import type { init } from "@sentry/nextjs";

type DataCollection = NonNullable<NonNullable<Parameters<typeof init>[0]>["dataCollection"]>;

// Must always be passed explicitly: leaving `dataCollection` unset makes the
// SDK collect cookies, full request/response bodies (login passwords), headers
// (including the IP-bearing `x-forwarded-for`/`fly-client-ip`), query
// parameters, and gen-AI inputs/outputs (article text).
const IP_AND_FORWARDING_KEYS = ["forwarded", "-ip", "remote-", "via", "-user"];

// The SDK filters every URL it collects (request URLs, breadcrumbs, span
// attributes) through `urlQueryParams`, and always filters param names
// containing one of its built-in snippets (`token`, `secret`, `password`,
// `passwd`, `auth`, `key`, ...). These are the names our URLs carry secrets or
// PII under that those snippets miss. Matched as case-insensitive substrings.
// Params that embed a whole URL hide that URL's params from this filtering, so
// they're filtered outright.
const SENSITIVE_URL_PARAMS = [
  // OAuth authorization codes: /oauth/app-callback, sign-in provider callbacks.
  "code",
  // /register?invite=
  "invite",
  // Google Reader ClientLogin `Email`.
  "email",
  // /login?redirect=/verify-email?token=…
  "redirect",
  // /save, /subscribe and /extension/save take a third-party URL, which can
  // carry its own credentials (private feed tokens).
  "url",
  // tRPC GET queries send their input as JSON, e.g. the social sign-in
  // buttons' `inviteToken` and `redirect`.
  "input",
];

// Headers whose value is a whole URL, which header filtering can't look inside:
// a same-origin request from /reset-password?token=… sends it as its Referer,
// and /verify-email's redirect to /login carries the token in its Location.
const URL_HEADERS = ["referer", "location"];

export const SENTRY_DATA_COLLECTION: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: [...IP_AND_FORWARDING_KEYS, ...URL_HEADERS] },
    response: { deny: [...IP_AND_FORWARDING_KEYS, ...URL_HEADERS] },
  },
  httpBodies: [],
  urlQueryParams: { deny: [...IP_AND_FORWARDING_KEYS, ...SENSITIVE_URL_PARAMS] },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
};
