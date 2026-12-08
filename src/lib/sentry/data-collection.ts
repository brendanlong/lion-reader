import type { init } from "@sentry/nextjs";

type DataCollection = NonNullable<NonNullable<Parameters<typeof init>[0]>["dataCollection"]>;

// Must always be passed explicitly: leaving `dataCollection` unset makes the
// SDK collect cookies, full request/response bodies (login passwords), headers
// (including the IP-bearing `x-forwarded-for`/`fly-client-ip`), query
// parameters, and gen-AI inputs/outputs (article text).
const IP_AND_FORWARDING_KEYS = ["forwarded", "-ip", "remote-", "via", "-user"];

// The SDK filters every URL it collects (request URLs, breadcrumbs, span
// attributes, Referer) through `urlQueryParams`, and always filters param names
// containing one of its built-in snippets (`token`, `secret`, `password`,
// `passwd`, `auth`, `key`, ...). These are the names our URLs carry secrets or
// PII under that those snippets miss. Matched as case-insensitive substrings.
const SENSITIVE_URL_PARAMS = [
  // OAuth authorization codes: /oauth/app-callback, sign-in provider callbacks.
  "code",
  // /register?invite=
  "invite",
  // Google Reader ClientLogin `Email`.
  "email",
  // /login?redirect= embeds another URL's whole query, e.g. /verify-email?token=.
  "redirect",
];

export const SENTRY_DATA_COLLECTION: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: IP_AND_FORWARDING_KEYS },
    response: { deny: IP_AND_FORWARDING_KEYS },
  },
  httpBodies: [],
  urlQueryParams: { deny: [...IP_AND_FORWARDING_KEYS, ...SENSITIVE_URL_PARAMS] },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
};
