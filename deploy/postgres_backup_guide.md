# PostgreSQL Backup Setup with Cron (EC2 + Docker + S3)

## Overview

Guide to automate PostgreSQL backups, upload to S3, and schedule with
cron.

------------------------------------------------------------------------

## Backup Script

Path: /home/ec2-user/postgress.backp.sh

(Refer to script from chat)

------------------------------------------------------------------------

## Make Script Executable

chmod +x /home/ec2-user/postgress.backp.sh

------------------------------------------------------------------------

## Test Script

/bin/bash /home/ec2-user/postgress.backp.sh tail -f
/home/ec2-user/pg_backup.log

------------------------------------------------------------------------

## Cron Setup

### Every 6 Hours

0 */6 * \* \* /bin/bash /home/ec2-user/postgress.backp.sh \>\>
/home/ec2-user/pg_backup.log 2\>&1

### Test Every Minute

-   -   -   -   -   /bin/bash /home/ec2-user/postgress.backp.sh \>\>
                    /home/ec2-user/pg_backup.log 2\>&1

------------------------------------------------------------------------

## Fix Cron Issues

sudo systemctl start crond sudo systemctl enable crond sudo systemctl
status crond

------------------------------------------------------------------------

## Debug

grep CRON /var/log/messages tail -f /home/ec2-user/pg_backup.log

------------------------------------------------------------------------

## Notes

-   Ensure correct file names
-   EC2 runs in UTC timezone
-   Add PATH in script for cron

------------------------------------------------------------------------

## Output Example

aukra-prod_20260412_060000.sql.gz

Stored in: s3://postgress-data-backup/postgres-db-backups/YYYY-MM-DD/
