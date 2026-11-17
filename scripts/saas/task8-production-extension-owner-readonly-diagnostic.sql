-- TASK 8 / EXTENSION-OWNER-DIAGNOSTIC-25A. Catalog only; no installer replay.
-- Manually select isolated TEST Supabase project bshkrtyrykaxaypzntzv.
-- The project label below is not SQL proof of the dashboard project identity.
-- End an aborted transaction first. This does not undo an already committed install.
rollback;
begin isolation level repeatable read read only;
set local lock_timeout='2s';
set local statement_timeout='15s';
set local search_path=pg_catalog;
select jsonb_build_object(
 'check','TASK8_PRODUCTION_EXTENSION_OWNER_DIAGNOSTIC_V1',
 'result','CAPTURED',
 'capturedAt',current_timestamp,
 'scope','CATALOG_ONLY_NO_APPLICATION_ROWS_OR_RAW_ROUTINE_BODIES_EXPORTED',
 'manualProjectBinding','bshkrtyrykaxaypzntzv',
 'projectIdentityVerifiedBySql',false,
 'transactionReadOnly',current_setting('transaction_read_only'),
 'transactionIsolation',current_setting('transaction_isolation'),
 'operator',jsonb_build_object('role',current_user,'sessionRole',session_user,
  'selectedRole',current_setting('role',true),'database',current_database(),
  'serverVersionNum',current_setting('server_version_num'),
  'attributes',(select jsonb_build_object('login',r.rolcanlogin,'superuser',r.rolsuper,'inherit',r.rolinherit,
   'bypassRls',r.rolbypassrls,'createRole',r.rolcreaterole,'createDb',r.rolcreatedb,'replication',r.rolreplication)
   from pg_roles r where r.rolname=current_user)),
 'roles',(select jsonb_agg(jsonb_build_object('name',wanted.name,'present',r.oid is not null,
  'login',r.rolcanlogin,'superuser',r.rolsuper,'inherit',r.rolinherit,'bypassRls',r.rolbypassrls,
  'createRole',r.rolcreaterole,'createDb',r.rolcreatedb,'replication',r.rolreplication,
  'operatorMember',pg_has_role(current_user,r.oid,'MEMBER'),
  'operatorUsage',pg_has_role(current_user,r.oid,'USAGE'),
  'operatorSet',pg_has_role(current_user,r.oid,'SET'))order by wanted.name)
  from(values('postgres'),('supabase_admin'),('saas_control_owner'),('app_tenant_runtime'))wanted(name)
  left join pg_roles r on r.rolname=wanted.name),
 'memberships',(select coalesce(jsonb_agg(jsonb_build_object('role',r.rolname,'member',u.rolname,
  'grantor',g.rolname,'admin',m.admin_option,'inherit',m.inherit_option,'set',m.set_option)
  order by r.rolname,u.rolname,g.rolname),'[]'::jsonb)
  from pg_auth_members m join pg_roles r on r.oid=m.roleid join pg_roles u on u.oid=m.member
  join pg_roles g on g.oid=m.grantor
  where r.rolname in('saas_control_owner','app_tenant_runtime')or u.rolname in('saas_control_owner','app_tenant_runtime')),
 'namespaces',(select jsonb_agg(jsonb_build_object('name',wanted.name,'present',n.oid is not null,
  'owner',pg_get_userbyid(n.nspowner),'operatorUsage',has_schema_privilege(current_user,n.oid,'USAGE'),
  'operatorCreate',has_schema_privilege(current_user,n.oid,'CREATE'),
  'acl',(select coalesce(jsonb_agg(jsonb_build_object('grantee',coalesce(r.rolname,'PUBLIC'),
   'grantor',pg_get_userbyid(a.grantor),'privilege',a.privilege_type,'grantable',a.is_grantable)
   order by coalesce(r.rolname,'PUBLIC'),pg_get_userbyid(a.grantor),a.privilege_type),'[]'::jsonb)
   from aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner)))a left join pg_roles r on r.oid=a.grantee))order by wanted.name)
  from(values('saas_control'),('saas_billing_test'),('saas_billing_projection_test'),('saas_domains_test'))wanted(name)
  left join pg_namespace n on n.nspname=wanted.name),
 'settingsRelations',(select jsonb_agg(jsonb_build_object('relation',wanted.name,'present',c.oid is not null,
  'owner',pg_get_userbyid(c.relowner),'kind',c.relkind,'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity,
  'operatorIsOwner',c.relowner=(select oid from pg_roles where rolname=current_user),
  'operatorOwnerUsage',pg_has_role(current_user,c.relowner,'USAGE'),
  'operatorOwnerSet',pg_has_role(current_user,c.relowner,'SET'),
  'operatorSelect',has_table_privilege(current_user,c.oid,'SELECT'),
  'operatorUpdate',has_table_privilege(current_user,c.oid,'UPDATE'),
  'acl',(select coalesce(jsonb_agg(jsonb_build_object('grantee',coalesce(r.rolname,'PUBLIC'),
   'grantor',pg_get_userbyid(a.grantor),'privilege',a.privilege_type,'grantable',a.is_grantable)
   order by coalesce(r.rolname,'PUBLIC'),pg_get_userbyid(a.grantor),a.privilege_type),'[]'::jsonb)
   from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner)))a left join pg_roles r on r.oid=a.grantee),
  'policies',(select coalesce(jsonb_agg(jsonb_build_object('name',p.polname,'command',p.polcmd,
   'permissive',p.polpermissive,'usingFingerprintLf',md5(replace(pg_get_expr(p.polqual,p.polrelid),E'\r\n',E'\n')),
   'checkFingerprintLf',md5(replace(pg_get_expr(p.polwithcheck,p.polrelid),E'\r\n',E'\n')))
   order by p.polname),'[]'::jsonb)from pg_policy p where p.polrelid=c.oid))order by wanted.name)
  from(values('saas_billing_test.settings'),('saas_billing_projection_test.settings'),('saas_domains_test.settings'))wanted(name)
  left join pg_class c on c.oid=to_regclass(wanted.name)),
 'extensionObjects',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,
  'kind',c.relkind,'owner',pg_get_userbyid(c.relowner),'rls',c.relrowsecurity,'forceRls',c.relforcerowsecurity)
  order by n.nspname,c.relname),'[]'::jsonb)from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in('saas_billing_projection_test','saas_domains_test')and c.relkind in('r','p','S','v','m','f')),
 'extensionRoutines',(select coalesce(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',p.proname,
  'arguments',pg_get_function_identity_arguments(p.oid),'owner',pg_get_userbyid(p.proowner),
  'definer',p.prosecdef,'configFingerprint',md5(p.proconfig::text),
  'definitionFingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')))
  order by n.nspname,p.proname,pg_get_function_identity_arguments(p.oid)),'[]'::jsonb)
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname in('saas_billing_projection_test','saas_domains_test')and p.prokind='f'),
 'defaultPrivileges',(select coalesce(jsonb_agg(jsonb_build_object('owner',r.rolname,
  'namespace',case when d.defaclnamespace=0 then'GLOBAL'else n.nspname end,'objectType',d.defaclobjtype,
  'grants',(select coalesce(jsonb_agg(jsonb_build_object('grantee',coalesce(u.rolname,'PUBLIC'),
   'grantor',pg_get_userbyid(a.grantor),'privilege',a.privilege_type,'grantable',a.is_grantable)
   order by coalesce(u.rolname,'PUBLIC'),pg_get_userbyid(a.grantor),a.privilege_type),'[]'::jsonb)
   from aclexplode(d.defaclacl)a left join pg_roles u on u.oid=a.grantee))
  order by r.rolname,d.defaclnamespace,d.defaclobjtype),'[]'::jsonb)
  from pg_default_acl d join pg_roles r on r.oid=d.defaclrole left join pg_namespace n on n.oid=d.defaclnamespace
  where r.rolname=current_user or r.rolname='saas_control_owner'),
 'eventTriggers',(select coalesce(jsonb_agg(jsonb_build_object('name',e.evtname,'event',e.evtevent,
  'enabled',e.evtenabled,'tags',e.evttags,'owner',pg_get_userbyid(e.evtowner),
  'routine',n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
  'routineOwner',pg_get_userbyid(p.proowner),'definer',p.prosecdef,'volatility',p.provolatile,
  'bodyMentionsRowLevelSecurity',p.prosrc ~* 'row[[:space:]]+level[[:space:]]+security',
  'bodyMentionsAlterTable',p.prosrc ~* 'alter[[:space:]]+table',
  'bodyMentionsDdlCommands',p.prosrc ~* 'pg_event_trigger_ddl_commands',
  'configFingerprint',md5(p.proconfig::text),'aclFingerprint',md5(p.proacl::text),
  'definitionFingerprintLf',md5(replace(pg_get_functiondef(p.oid),E'\r\n',E'\n')))
  order by e.evtname),'[]'::jsonb)from pg_event_trigger e join pg_proc p on p.oid=e.evtfoid
  join pg_namespace n on n.oid=p.pronamespace),
 'applicationRowsRead',false,'applicationHelpersExecuted',false,'runtimeFlagsRead',false,
 'schemaOrPrivilegeChanges',false,'installerReplayed',false,'providerApiCalled',false,
 'targetInstallationAccepted',false
)as task8_result;
commit;
