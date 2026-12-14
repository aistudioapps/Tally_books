-- STRICTLY READ-ONLY inspection of a HOSTED Supabase Postgres (SD-13, SD-02, SD-08).
-- NOT RUN by anyone yet. The assistant has no access to the hosted project and will not get any without the owner's
-- explicit approval. Run it yourself in the Supabase SQL editor (or psql) and paste the OUTPUT back; the output holds
-- setting values, role names, extension names and privilege lists only. It contains no passwords, keys, vault data,
-- row data from any table, or personal data.
--
-- Safety: the transaction is READ ONLY (any attempt to write fails), it reads catalog views only, and it ends with
-- ROLLBACK. It does NOT call CREATE EXTENSION: the optional "creation probe" is a separate, explicitly approved step
-- (docs/runbooks/hosted-readonly-inspection.md, Tier 2).
-- Run as the `postgres` role (the SQL editor default). No other privilege is needed.
BEGIN READ ONLY;

-- 1. Who am I, which server
SELECT current_user AS connected_as, session_user, current_database() AS db, version() AS server;

-- 2. Platform settings that decide SD-13 (extension creation) and log leakage of bound parameters
SELECT name, setting
  FROM pg_settings
 WHERE name IN (
   'supautils.privileged_extensions', 'supautils.privileged_role', 'supautils.extension_custom_scripts_path',
   'supautils.reserved_roles', 'shared_preload_libraries', 'log_parameter_max_length',
   'log_parameter_max_length_on_error', 'log_statement', 'log_min_duration_statement', 'row_security',
   'statement_timeout', 'idle_in_transaction_session_timeout', 'password_encryption', 'ssl')
 ORDER BY name;

-- 3. Installed extensions, and which more the platform offers (a creatable one is only dangerous if listed in 2.)
SELECT extname, extversion, extnamespace::regnamespace AS in_schema FROM pg_extension ORDER BY 1;
SELECT name AS available_not_installed FROM pg_available_extensions WHERE installed_version IS NULL ORDER BY 1;

-- 4. Roles and their attributes (no password data is selected) and who is a member of whom
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin, rolreplication
  FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1;
SELECT member.rolname AS role, granted.rolname AS member_of, am.inherit_option, am.set_option
  FROM pg_auth_members am
  JOIN pg_roles member ON member.oid = am.member
  JOIN pg_roles granted ON granted.oid = am.roleid
 WHERE member.rolname !~ '^pg_' ORDER BY 1, 2;

-- 5. Privileges on the database and the schemas that matter
SELECT datname, datacl::text FROM pg_database WHERE datname = current_database();
SELECT nspname, pg_get_userbyid(nspowner) AS owner, nspacl::text
  FROM pg_namespace WHERE nspname IN ('public', 'extensions', 'auth', 'storage', 'vault', 'app', 'app_meta') ORDER BY 1;

-- 6. Data API exposure: what the API roles can reach (our tables must not appear; D-004)
SELECT grantee, table_schema, count(*) AS granted_table_privileges
  FROM information_schema.role_table_grants
 WHERE grantee IN ('anon', 'authenticated', 'service_role') AND table_schema NOT IN ('pg_catalog', 'information_schema')
 GROUP BY 1, 2 ORDER BY 1, 2;
SELECT schemaname, tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY 2;

-- 7. If Khata Grid is already installed there: the reviewed definer functions and policies (read-only counts and names)
SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer
  FROM pg_proc p WHERE p.pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'app') ORDER BY 1;
SELECT count(*) AS policies_in_app FROM pg_policies WHERE schemaname = 'app';

ROLLBACK;
