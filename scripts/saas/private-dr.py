"""Windows operator drill. Only the backup command can connect to the hosted project."""
import concurrent.futures, ctypes as ct, hashlib, io, json, os, pathlib, secrets
import socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request, zipfile

Path = pathlib.Path
PG = Path(os.getenv("PG_BIN",r"C:\Program Files\PostgreSQL\17\bin"))
ROOT = Path(os.environ["LOCALAPPDATA"])/"ServeHotels"/"recovery"
PROJECT = "bshkrtyrykaxaypzntzv"
SCHEMAS = ["public","saas_control","saas_billing_projection_test","saas_billing_test","saas_domain_dispatch_test","saas_domains_test","saas_provider_recovery_test","supabase_migrations"]
ENV = {k:v for k,v in os.environ.items() if k.upper() in ("PATH","SYSTEMROOT","TEMP","TMP","WINDIR","USERPROFILE","APPDATA","LOCALAPPDATA","COMSPEC")}
class Blob(ct.Structure):
    _fields_ = [("size",ct.c_uint32),("data",ct.c_void_p)]

def protect(data, encrypt):
    source = ct.create_string_buffer(data)
    block, result = Blob(len(data),ct.addressof(source)), Blob()
    call = ct.windll.crypt32.CryptProtectData if encrypt else ct.windll.crypt32.CryptUnprotectData
    if not call(ct.byref(block),None,None,None,None,1,ct.byref(result)):
        raise ct.WinError()
    try:
        return ct.string_at(result.data,result.size)
    finally:
        ct.windll.kernel32.LocalFree(ct.c_void_p(result.data))

def pg(name,env,*args,data=None,cwd=None):
    if name=="pg_ctl":
        # A long-lived Windows server can inherit anonymous pipe handles from pg_ctl.
        subprocess.run([PG/"pg_ctl.exe",*args],env=env,cwd=cwd,stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=85)
        return b""
    output=subprocess.run([PG/(name+".exe"),*args],env=env,input=data,cwd=cwd,
                          stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=240)
    if output.returncode:
        # Credentials, database records and SQL statements must never appear in the log.
        errors=output.stderr.decode(errors="replace").splitlines()
        print(name, next((l[:180] for l in errors if "ERROR:" in l or "FATAL:" in l or "error:" in l), "failed"),flush=True)
        raise RuntimeError(name+" failed")
    return output.stdout

def sql(env,query):
    return pg("psql",env,"-XqAtw","-v","ON_ERROR_STOP=1",data=query.encode()).decode("utf8").strip()

def digest(data):
    return hashlib.sha256(data).hexdigest()

def catalog(env):
    names=",".join("'"+s+"'" for s in SCHEMAS)
    return sql(env, "select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ("+names+") order by 1").splitlines()

def hashes(env,tables):
    # Sort row hashes independently of platform collation and physical tuple order.
    values=sql(env,"\n".join("select count(*),sha256(convert_to(coalesce(string_agg(x,'' order by x collate \"C\"),''),'UTF8')) from (select encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') x from "+table+" t) s;" for table in tables))
    return dict(zip(tables,values.splitlines(),strict=True))

def download_objects(items,creds):
    def download(item):
        bucket,name,size,version=item
        if bucket!="hotel-assets" or ".." in name.split("/") or not size:
            raise RuntimeError("Unexpected storage inventory")
        url="https://"+PROJECT+".supabase.co/storage/v1/object/authenticated/"+bucket+"/"+urllib.parse.quote(name,safe="/")
        key=creds["storage"]
        request=urllib.request.Request(url,headers={"apikey":key,"Authorization":"Bearer "+key})
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self,*args):
                raise RuntimeError("Unexpected redirect")
        for attempt in range(3):
            try:
                with urllib.request.build_opener(NoRedirect).open(request,timeout=45) as response:
                    data=response.read(size+1)
                if len(data)!=size: raise RuntimeError("Storage length mismatch")
                return data
            except OSError:
                if attempt==2: raise RuntimeError("Object read failed") from None
                time.sleep(1)
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        objects=list(pool.map(download,items))
    print("Storage objects",len(objects),flush=True)
    return objects

def backup(creds):
    src=dict(ENV,PGHOST="aws-1-ap-northeast-1.pooler.supabase.com",PGPORT="5432",
             PGDATABASE="postgres",PGUSER="postgres."+PROJECT,PGPASSWORD=creds["password"],
             PGSSLMODE="verify-full",PGSSLROOTCERT=str(Path(__file__).resolve().parents[2]/"certs/prod-ca-2021.crt"),
             PGOPTIONS="-c default_transaction_read_only=on -c TimeZone=UTC",PGCONNECT_TIMEOUT="15")
    if sql(src,"select not production_activation and provider_mode='mock_test' from saas_control.runtime_config")!="t":
        raise RuntimeError("Expected a locked private environment")
    print("Connected read-only",flush=True)
    tables=catalog(src)
    if not all(any(t.startswith(s+".") for t in tables) for s in SCHEMAS):
        raise RuntimeError("Missing application schema")
    items=json.loads(sql(src,"select json_agg(json_build_array(bucket_id,name,(metadata->>'size')::bigint,version)) from storage.objects"))
    objects=download_objects(items,creds)
    dump=pg("pg_dump",src,"-Fc","-w","--lock-wait-timeout=5000",*["--schema="+s for s in SCHEMAS])
    records=hashes(src,tables)
    current=json.loads(sql(src,"select json_agg(json_build_array(bucket_id,name,(metadata->>'size')::bigint,version)) from storage.objects"))
    if sorted(items)!=sorted(current): raise RuntimeError("Storage changed during backup")
    roles=sql(src,"select rolname from pg_roles where rolname !~ '^pg_' and rolname <> 'postgres'").splitlines()
    manifest=dict(project=PROJECT,tables=records,roles=roles,items=items,hashes=[digest(v) for v in objects],database=digest(dump))
    blob=io.BytesIO()
    with zipfile.ZipFile(blob,"w") as bundle:
        bundle.writestr("manifest",json.dumps(manifest))
        bundle.writestr("database",dump)
        for idx,data in enumerate(objects): bundle.writestr(str(idx),data)
    ROOT.mkdir(exist_ok=True,parents=True)
    dest=ROOT/(time.strftime("%Y%m%d-%H%M%S")+".dpapi")
    with dest.open("xb") as file: file.write(protect(blob.getvalue(),True))
    print("Protected backup",dest.name,len(tables),"tables",dest.stat().st_size,"bytes")

if __name__=="__main__" and sys.argv[1:]==["backup"]:
    backup(json.load(sys.stdin))


def ident(value):
    return '"'+value.replace('"','""')+'"'

def qualified(value):
    return ".".join(ident(v) for v in value.split("."))

def restore_logical(env,backup):
    # Trusted, authenticated operator archive only. No application login roles or traffic.
    schema=backup["schema"]
    commands=["set check_function_bodies=off;"]
    for n in SCHEMAS:
        if n!="public": commands.append("create schema "+ident(n)+";")
    for seq in schema["sequences"]:
        obj=qualified(seq["schemaname"]+"."+seq["sequencename"])
        commands.append("create sequence "+obj+" as "+seq["data_type"]+";")
        if seq["last_value"] is not None:
            commands.append("select setval('"+obj+"',"+str(seq["last_value"])+");")
    for table,fields in backup["columns"].items():
        columns=[ident(f["col"])+" "+f["type"]+(" not null" if f["required"] else "") for f in fields]
        commands.append("create table "+qualified(table)+"("+",".join(columns)+");")
    sql(env,"\n".join(commands))
    statements=[]
    for table,rows in backup["tables"].items():
        if rows=="[]": continue
        target=qualified(table)
        # Embedded decimal and JSONB values must retain the original decimal scale.
        json.loads(rows)
        body=rows.replace("'","''")
        statements.append("insert into "+target+" select * from jsonb_populate_recordset(null::"+target+",'"+body+"'::jsonb);")
    sql(env,"set standard_conforming_strings=on;\n"+"\n".join(statements))
    sql(env,"set check_function_bodies=off;\n"+";\n".join(backup["routine"])+";")
    ddl=[]
    for table,fields in backup["columns"].items():
        for f in fields:
            if f["default"] is not None:
                ddl.append("alter table "+qualified(table)+" alter column "+ident(f["col"])+" set default "+f["default"])
    ddl.extend(schema["indexes"])
    for table,name,definition,kind in sorted(backup["constraints"],key=lambda x:x[-1]=="f"):
        if kind=="t": continue  # Restored once by CREATE CONSTRAINT TRIGGER below.
        ddl.append("alter table "+qualified(table)+" add constraint "+ident(name)+" "+definition)
    ddl.extend(schema["triggers"])
    for p in schema["policies"]:
        roles=", ".join("public" if r=="public" else ident(r) for r in p["roles"])
        policy="create policy "+ident(p["policyname"])+" on "+qualified(p["schemaname"]+"."+p["tablename"])
        policy+=" as "+p["permissive"]+" for "+p["cmd"]+" to "+roles
        if p["qual"]: policy+=" using ("+p["qual"]+")"
        if p["with_check"]: policy+=" with check ("+p["with_check"]+")"
        ddl.append(policy)
    for table,enabled,forced in schema["rls"]:
        if enabled: ddl.append("alter table "+qualified(table)+" enable row level security")
        if forced: ddl.append("alter table "+qualified(table)+" force row level security")
    sql(env,";\n".join(ddl)+";")
    print("Rebuilt",len(backup["routine"]),"routines",len(backup["constraints"]),"constraints",
          len(schema["policies"]),"policies",len(schema["triggers"]),"triggers",flush=True)

def restore(name,roundtrip=False):
    import gzip,re
    start=time.monotonic()
    logical=None
    if re.fullmatch(r"[0-9]{8}-[0-9]{6}\.dpapi",name):
        archive=zipfile.ZipFile(io.BytesIO(protect((ROOT/name).read_bytes(),False)))
        spec=json.loads(archive.read("manifest"))
        dump=archive.read("database")
        if spec["project"]!=PROJECT or digest(dump)!=spec["database"]: raise ValueError("Archive mismatch")
    elif re.fullmatch("[a-z0-9-]{2,60}",name):
        location=ROOT/name
        logical=json.loads(gzip.decompress(protect((location/"rows.dpapi").read_bytes(),False)))
        assets=(location/"assets.dpapi").read_bytes()
        if logical["project"]!=PROJECT or digest(assets)!=logical["assets"]: raise ValueError("Wrong recovery set")
        archive=zipfile.ZipFile(io.BytesIO(protect(assets,False)))
        spec=json.loads(archive.read("manifest"))
        spec["roles"]=logical["schema"]["roles"]
        spec["tables"]={t:str(v[0])+"|\\x"+v[1] for t,v in logical["verify"].items()}
    else: raise ValueError("Invalid backup name")
    with tempfile.TemporaryDirectory(prefix="restore-",dir=ROOT) as tmp:
        root=Path(tmp)
        for i,(obj,expected) in enumerate(zip(spec["items"],spec["hashes"],strict=True)):
            file=root/("asset-"+str(i))
            file.write_bytes(archive.read(str(i)))
            if file.stat().st_size!=obj[2] or digest(file.read_bytes())!=expected: raise ValueError("Asset mismatch")
        print("Restored and hashed",len(spec["items"]),"objects",flush=True)
        pwd=secrets.token_hex(32)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1",0))
            port=str(probe.getsockname()[1])
        env=dict(ENV,PGUSER="postgres",PGHOST="127.0.0.1",PGDATABASE="postgres",PGPORT=port,PGPASSWORD=pwd,
                 PGOPTIONS="-c TimeZone=UTC",PGSSLMODE="disable")
        data=root/"db"
        pw=root/"initial"
        pw.write_text(pwd+"\n",encoding="ascii")
        try:
            pg("initdb",ENV,"-U","postgres","-D",data,"--auth=scram-sha-256","--pwfile",pw,"--encoding=UTF8","--locale=C")
        finally:
            pw.unlink(missing_ok=True)
        with (data/"postgresql.conf").open("a") as f:
            f.write(f"\nlisten_addresses='127.0.0.1'\nport={port}\nlog_min_error_statement=panic\nlog_min_messages=fatal\n")
        pg("pg_ctl",ENV,"-D",data,"-l",root/"pg.log","-w","start",cwd=root)
        try:
            if sql(env,"select current_setting('data_directory')").replace("\\","/").casefold()!=data.as_posix().casefold():
                raise RuntimeError("Unexpected local target")
            roles="".join('CREATE ROLE "' + role.replace('"','""') + '" NOLOGIN;' for role in spec["roles"])
            sql(env,roles+"CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto SCHEMA extensions;"
                'CREATE EXTENSION "uuid-ossp" SCHEMA extensions; CREATE EXTENSION btree_gist;')
            if logical:
                restore_logical(env,logical)
                if roundtrip:
                    if hashes(env,catalog(env))!=spec["tables"]:
                        raise RuntimeError("Logical restore failed source verification")
                    dump=pg("pg_dump",env,"-Fc","-w",*["--schema="+s for s in SCHEMAS])
                    sql(env,"create database drill_copy template template0;")
                    env=dict(env,PGDATABASE="drill_copy")
                    sql(env,"CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto SCHEMA extensions;"
                        'CREATE EXTENSION "uuid-ossp" SCHEMA extensions; CREATE EXTENSION btree_gist;')
                    print("Validated logical restore. Testing native dump in a second database.",flush=True)
            if not logical or roundtrip:
                # A schema-filtered dump explicitly creates public, already present in template0.
                toc=pg("pg_restore",env,"--list",data=dump).splitlines()
                listing=root/"restore.list"
                listing.write_bytes(b"\n".join(v for v in toc if b" SCHEMA - public " not in v)+b"\n")
                pg("pg_restore",env,"--exit-on-error","--no-owner","--no-privileges","--single-transaction",
                   "--use-list",listing,"-d",env["PGDATABASE"],data=dump)
            tables=catalog(env)
            actual=hashes(env,tables)
            mismatch=[k for k in set(actual)|set(spec["tables"]) if actual.get(k)!=spec["tables"].get(k)]
            if mismatch: raise RuntimeError("Table mismatches: "+",".join(mismatch))
            if sql(env,"select not production_activation from saas_control.runtime_config")!="t": raise RuntimeError("Unexpected activation")
            print("Verified",len(actual),"tables",sum(int(s.split("|")[0]) for s in actual.values()),"rows",
                  len(spec["items"]),"assets",round(time.monotonic()-start,2),"seconds")
        finally:
            pg("pg_ctl",ENV,"-D",data,"-w","stop","-m","fast",cwd=root)


if __name__=="__main__" and sys.argv[1:2]==["restore"]:
    restore(sys.argv[2],sys.argv[3:]==["--roundtrip"])
