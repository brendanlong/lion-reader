# healthchecks.io — the dead-man's-switch monitors. What each one means and which
# process pings it is in ../docs/DESIGN.md ("Observability"). A check with an
# `env_var` is pinged by the Fly app through that secret; one without is wired
# up inside Terraform (backup-health.tf).

# Looked up rather than hardcoded so a recreated channel needs no code change.
# `kind` alone is a unique-enough selector while there is one integration; on a
# miss the provider returns a null id rather than failing, so match on `name`
# too if a second email channel ever appears.
data "healthchecksio_channel" "email" {
  kind = "email"
}

locals {
  # timeout: how long a check may go unpinged before it is late: the interval
  #          its pinger uses (named in each check), so change them together.
  # grace:   how much longer before it goes down and notifies.
  # `slug` is left undeclared, so renaming a check does not move it. Deliberate:
  # ping URLs use the uuid, and a stable slug keeps slug-based URLs working.
  healthchecks = {
    worker = {
      name    = "Lion Reader Worker Liveness"
      env_var = "WORKER_HEARTBEAT_URL"
      timeout = 60 # WORKER_HEARTBEAT_INTERVAL_MS, scripts/worker.ts
      grace   = 900
    }
    feed_health = {
      name    = "Lion Reader Feed Fetch Health"
      env_var = "FEED_HEALTH_HEARTBEAT_URL"
      timeout = 900 # MONITOR_FEED_HEALTH_INTERVAL_MS, src/server/jobs/queue.ts
      grace   = 1200
    }
    discord_bot = {
      name    = "Lion Reader Discord Bot Liveness"
      env_var = "DISCORD_BOT_HEARTBEAT_URL"
      timeout = 300 # DISCORD_BOT_HEARTBEAT_INTERVAL_MS, scripts/discord-bot.ts
      grace   = 1800
    }
    backup_health = {
      name    = "Lion Reader Postgres Base Backups"
      env_var = null
      timeout = 3600 # the hourly cron in backup-health.tf
      grace   = 7200
    }
  }
}

# One resource rather than one per check: `channels` is what must not be got wrong —
# omitting it detaches every notification and leaves the checks green — so it is
# declared once.
resource "healthchecksio_check" "this" {
  for_each = local.healthchecks

  name     = each.value.name
  timeout  = each.value.timeout
  grace    = each.value.grace
  tags     = ["lion-reader"]
  channels = [data.healthchecksio_channel.email.id]

  lifecycle {
    # A channel lookup miss yields a null id, not an error. SDKv2 does refuse
    # the null one layer down ("Null value found in list"), so this is for the
    # message rather than the outcome. Compare against null, not "": a data
    # source with no match comes back as all-null attributes.
    precondition {
      condition     = data.healthchecksio_channel.email.id != null
      error_message = "No healthchecks.io channel of kind \"email\" found. Fix the lookup before applying — these checks must not be left with no notification channel."
    }
  }
}
