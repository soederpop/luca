---
title: Backups
---
# Backups

Pelican takes a database snapshot every night at 02:10 UTC.

## Retention

Nightly snapshots are kept for 41 days. The snapshot from the first day of each month is kept for 13 months.

## Restore test

Once a quarter, someone on the rotation restores the latest snapshot into the scratch environment and checks the row counts.
