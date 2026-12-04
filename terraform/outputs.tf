output "cloudflare_nameservers" {
  description = "Nameservers the registrar must delegate to."
  value       = cloudflare_zone.lionreader.name_servers
}

output "cloudflare_zone_status" {
  description = "Zone activation status (active once the nameservers propagate)."
  value       = cloudflare_zone.lionreader.status
}

# Sensitive because the provider returns the public and secret DSNs as one map,
# not because the public DSN is secret — it ships in the client bundle.
output "sentry_dsn" {
  description = "Public DSN for the Sentry project."
  value       = sentry_key.default.dsn["public"]
  sensitive   = true
}

# A ping URL is a write-only capability rather than a read secret, but it still
# lets anyone forge an "I'm alive" — hence sensitive.
output "healthcheck_ping_urls" {
  description = "healthchecks.io ping URLs, by the env var that carries them."
  value = {
    for k, v in local.healthchecks : v.env_var => healthchecksio_check.this[k].ping_url
    if v.env_var != null
  }
  sensitive = true
}

output "mailgun_sending_key" {
  description = "The app's MAILGUN_SENDING_KEY."
  value       = mailgun_api_key.app_sending.secret
  sensitive   = true
}

output "turnstile_site_key" {
  description = "The app's TURNSTILE_SITE_KEY (public; it ships to the browser)."
  value       = cloudflare_turnstile_widget.signup.sitekey
}

output "turnstile_secret_key" {
  description = "The app's TURNSTILE_SECRET_KEY."
  value       = cloudflare_turnstile_widget.signup.secret
  sensitive   = true
}

# Stripe returns the signing secret only when it creates the endpoint.
output "stripe_webhook_secret" {
  description = "The app's STRIPE_WEBHOOK_SECRET."
  value       = stripe_webhook_endpoint.app.secret
  sensitive   = true
}

output "stripe_portal_configuration" {
  description = "The app's STRIPE_PORTAL_CONFIGURATION."
  value       = stripe_billing_portal_configuration.app.id
}
