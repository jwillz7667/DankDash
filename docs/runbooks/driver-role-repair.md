# Driver role repair after migration 0030 (audit L-3)

## Why this exists

Before the driver-lifecycle remediation, `POST /v1/driver/applications` set
`users.role = 'driver'` at submit time, for any caller. Two kinds of damage
followed:

1. **Pending applicants held the driver role.** They passed `DriverContextGuard`
   before an admin cleared their background check. Migration 0030 repairs this
   automatically: every user with `role = 'driver'` whose `drivers` row still
   has `background_check_passed_at IS NULL` is set back to `customer`. Admin
   activation promotes them again. Nothing for ops to do here.
2. **Staff and admin accounts that applied were demoted to `driver`.** Their
   previous role was overwritten and is not stored anywhere in the database
   (the old apply path wrote no audit row). The migration cannot guess it and
   does not try. Ops restores these by hand with the queries below.

## When to run it

Once, after 0030 is applied in each environment (staging, then production).
The queries are read-only; the fix is a deliberate per-account `UPDATE`.

## 1. Find candidates

Accounts that applied to drive and also hold an active dispensary staff
membership. Their global role should almost certainly match the membership
(`budtender`, `manager` or `owner`), not `customer` / `driver`:

```sql
SELECT u.id, u.email, u.role AS current_role, s.role AS staff_role,
       s.dispensary_id, d.background_check_passed_at
FROM users AS u
JOIN drivers AS d ON d.user_id = u.id
JOIN dispensary_staff AS s ON s.user_id = u.id AND s.removed_at IS NULL
WHERE u.role IN ('customer', 'driver')
ORDER BY u.id;
```

Accounts that acted with a privileged role before the demotion. `audit_log`
records the actor's role at the time of each audited action:

```sql
SELECT u.id, u.email, u.role AS current_role,
       array_agg(DISTINCT a.actor_role) AS past_roles,
       max(a.occurred_at) AS last_privileged_action
FROM users AS u
JOIN drivers AS d ON d.user_id = u.id
JOIN audit_log AS a ON a.actor_user_id = u.id
WHERE u.role IN ('customer', 'driver')
  AND a.actor_role IN ('budtender', 'manager', 'owner', 'admin', 'superadmin')
GROUP BY u.id, u.email, u.role
ORDER BY u.id;
```

## 2. Confirm with a human

For every candidate, confirm the intended role with the dispensary owner (staff)
or the platform lead (admin / superadmin) before changing anything. A person can
legitimately be both a budtender and a driver applicant; the global role decides
which surfaces they can use, so pick the one the business wants.

Never restore `admin` or `superadmin` from query output alone. Those need the
platform lead's written approval in the incident ticket.

## 3. Restore

One account per statement, inside a transaction, with an audit row:

```sql
BEGIN;
UPDATE users SET role = '<confirmed_role>'::user_role, updated_at = now()
WHERE id = '<user_id>' AND role IN ('customer', 'driver');
INSERT INTO audit_log (actor_user_id, actor_role, action, resource_type, resource_id, changes)
VALUES ('<operator_user_id>', '<operator_role>', 'user.role_restored', 'user', '<user_id>',
        jsonb_build_object('to', '<confirmed_role>', 'reason', 'audit L-3 driver role repair'));
COMMIT;
```

The account's existing access tokens still carry the old role until they expire
or refresh; `POST /v1/auth/refresh` re-reads the role.

## 4. Afterwards

The apply route now refuses non-customer callers (`403
DRIVER_APPLICATION_FORBIDDEN`), so a restored staff account cannot be demoted
again by applying. Close the ticket with the list of restored accounts.
