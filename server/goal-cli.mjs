import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadRuntime } from './runtime.mjs';
import { modelRef } from './profiles.mjs';
import { reviewChanges, sandboxProfile } from './coding.mjs';
import { digest, prepareWorkspace, relativeName, safePath, snapshotHash, workspaceSnapshot } from './workspace.mjs';
import { goalPolicy, openGoalRuntime } from './goal-runtime.mjs';

const input = properties => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const text = {type:'string'};
const tools = [
  {name:'read_file',description:'Read one explicitly authorized project file.',parameters:input({path:text})},
  {name:'write_file',description:'Replace an authorized file in the private goal workspace after exact approval.',parameters:input({
    path:text,beforeSha256:text,content:text,
  })},
  {name:'apply_patch',description:'Replace a single exact occurrence in an authorized file.',parameters:input({
    path:text,beforeSha256:text,oldText:text,newText:text,
  })},
  {name:'create_file',description:'Create a declared new file without overwriting anything.',parameters:input({path:text,content:text})},
  {name:'get_diff',description:'Inspect the current private-workspace patch.',parameters:input({})},
  {name:'run_check',description:'Run one named, preconfigured sandboxed check.',parameters:input({id:text})},
  {name:'complete_goal',description:'Reference observed files or named checks. The runtime verifies every acceptance criterion against saved evidence and current files.',parameters:input({
    summary:text,evidence:{type:'array',items:{anyOf:[input({path:text}),input({path:text,sha256:text}),input({check:text})]}},
  })},
  {name:'block_goal',description:'Record a concrete prerequisite preventing progress.',parameters:input({reason:text})},
  {name:'request_human',description:'Pause for a specific human decision.',parameters:input({reason:text})},
];
const controlTools = new Set(['complete_goal','block_goal','request_human']);
const mutations = new Set(['write_file','apply_patch','create_file']);
const runFile = promisify(execFile);

async function fileEvidence(project,path) {
  if (/(?:^|\/)SKILL\.md$|(?:^|\/)skills\/.+\.md$/.test(path))
    throw Error('Skill documents use the existing Pi skill access policy');
  const target = await safePath(project,path);
  const fd = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw Error('Expected a file of at most 64 KiB');
    const data = Buffer.alloc(65537);
    const {bytesRead} = await fd.read(data);
    if (bytesRead > 65536) throw Error('File exceeded 64 KiB');
    const bytes = data.subarray(0,bytesRead);
    return {path,sha256:digest(bytes),content:bytes.toString('utf8')};
  } finally { await fd.close(); }
}
async function maybeEvidence(project,path) {
  try { return await fileEvidence(project,path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function plannedMutation(project,call) {
  const {path,beforeSha256,oldText,newText} = call.arguments;
  let {content} = call.arguments;
  const before = await maybeEvidence(project,path);
  if ((before?.sha256 ?? null) !== (beforeSha256 ?? null))
    throw Error('Workspace file changed since the approved read');
  if (call.name === 'apply_patch') {
    const index = before.content.indexOf(oldText);
    if (index < 0 || index !== before.content.lastIndexOf(oldText))
      throw Error('Patch must match exactly once');
    content = before.content.slice(0,index)+newText+before.content.slice(index+oldText.length);
  }
  if (Buffer.byteLength(content) > 65536) throw Error('Replacement exceeds 64 KiB');
  return {path,beforeHash:before?.sha256 ?? null,afterHash:digest(Buffer.from(content)),content};
}
function stagedCreation(target,key) {
  if (!/^[a-f0-9-]{36}$/.test(key)) throw Error('Invalid creation checkpoint key');
  return join(dirname(target),'.goal-create-'+key);
}
async function recoverCreation(project,path,key) {
  const target = join(project,relativeName(path));
  if (await realpath(dirname(target)) !== dirname(target)) throw Error('Creation parent changed');
  const staged = stagedCreation(target,key);
  try {
    const [current,candidate] = await Promise.all([lstat(target),lstat(join(staged,'replacement'))]);
    if (current.isFile() && candidate.isFile() && current.dev===candidate.dev && current.ino===candidate.ino)
      await rm(staged,{recursive:true,force:true});
  } catch (error) {
    if (error.code!=='ENOENT') throw error;
    // The staged copy alone had no effect. Its approved content is in SQLite.
    await rm(staged,{recursive:true,force:true});
  }
}
function validateSpec(spec) {
  if (!Array.isArray(spec.readFiles) || !spec.readFiles.length || spec.readFiles.length > 30 ||
      !Array.isArray(spec.criteria)) throw Error('Provide readFiles and criteria arrays');
  const files = new Set(spec.readFiles.map(relativeName));
  const created = spec.createFiles ?? [];
  if (!Array.isArray(created) || created.length > 30 || created.some(path=>files.has(relativeName(path))))
    throw Error('createFiles must declare new paths outside readFiles');
  const mutationPaths = new Set([...(spec.writeFiles ?? []),...created]);
  const required = spec.requiredChangedFiles ?? [];
  if ((spec.requireChanges !== undefined && typeof spec.requireChanges !== 'boolean') ||
      !Array.isArray(required) || new Set(required).size !== required.length ||
      required.some(path=>!mutationPaths.has(path)) ||
      (spec.requireChanges === true && !mutationPaths.size))
    throw Error('Required changes must use declared writable or creation paths');
  if (spec.preapprovedMutationFiles !== undefined && (!Array.isArray(spec.preapprovedMutationFiles) ||
      spec.preapprovedMutationFiles.some(path=>!mutationPaths.has(path))))
    throw Error('Preapproved mutation paths must be declared write or creation paths');
  if (spec.writeFiles !== undefined && (!Array.isArray(spec.writeFiles) ||
      spec.writeFiles.some(path => !files.has(path)))) throw Error('Write paths must be in readFiles');
  const checks = spec.checks ?? [];
  if (!Array.isArray(checks) || checks.length > 20 || checks.some(check =>
    !/^[a-z0-9_-]{1,60}$/.test(check?.id ?? '') || !Array.isArray(check.argv) || !check.argv.length ||
    check.argv.length > 50 || check.argv.some(arg=>typeof arg !== 'string' || arg.length > 2000 || arg.includes('\0')) ||
    !isAbsolute(check.argv[0])) || new Set(checks.map(check=>check.id)).size !== checks.length)
    throw Error('Checks need unique IDs and exact absolute executable arguments');
  if (spec.approvalRequiredFiles !== undefined && (!Array.isArray(spec.approvalRequiredFiles) ||
      spec.approvalRequiredFiles.some(path => !files.has(path)))) throw Error('Approval paths must be in readFiles');
  for (const criterion of spec.criteria) {
    if (criterion?.check !== undefined) {
      if (!checks.some(check=>check.id === criterion.check) ||
          !Number.isInteger(criterion.exitCode) || criterion.exitCode < 0 || criterion.exitCode > 255)
        throw Error('Check criteria require a configured check and exact exit code');
      continue;
    }
    if (!criterion || !(files.has(criterion.path) || created.includes(criterion.path)) ||
        !((typeof criterion.contains === 'string' && criterion.contains.length > 0) ||
          /^[a-f0-9]{64}$/.test(criterion.sha256 ?? ''))) throw Error('Criteria require an authorized path and contains or SHA-256 evidence');
  }
}
export async function createGoalAdapter(rt, profileName, project) {
  const profile = rt.profiles[profileName];
  if (!profile) throw Error('Unknown model profile');
  const models = await rt.loadModels();
  const ref = modelRef(profile.maker);
  const model = models.getModel(ref.provider,ref.modelId);
  if (!model) throw Error('Configured goal model is unavailable');
  const outputLimit = Math.min(2048, profile.maxOutputTokens ?? 2048, model.maxTokens);
  const rates = ['input','output','cacheRead','cacheWrite'].map(k => model.cost?.[k]);
  if (!Number.isSafeInteger(model.contextWindow) || !Number.isSafeInteger(outputLimit) || outputLimit <= 0 ||
      !rates.every(n => Number.isFinite(n) && n >= 0)) throw Error('Model has no enforceable context or cost bounds');
  async function filesForSnapshot(goal) {
    const files = [...goal.spec.readFiles];
    for (const path of goal.spec.createFiles ?? []) if (await maybeEvidence(project,path)) files.push(path);
    return files;
  }
  const snapshot = async goal => snapshotHash(await workspaceSnapshot(project,{files:await filesForSnapshot(goal)}));
  return {
    reserve() {
      const tokens = model.contextWindow + outputLimit;
      return {tokens,cost:tokens * Math.max(...rates) / 1000000};
    },
    async model(goal, signal) {
      return models.streamSimple(model,{
        systemPrompt:goalPolicy,
        tools,
        messages:[
          {role:'user',content:JSON.stringify({objective:goal.spec.objective,criteria:goal.spec.criteria,
            files:goal.spec.readFiles,writeFiles:goal.spec.writeFiles,createFiles:goal.spec.createFiles,
            checks:goal.spec.checks?.map(({id})=>id)}),timestamp:goal.startedAt},
          ...goal.messages,
          {role:'user',content:'The goal is active. Take the next authorized action or use the designated completion or blocker tool.',timestamp:Date.now()},
        ],
      },{signal,maxTokens:outputLimit}).result();
    },
    policy(goal, call) {
      const protectedFiles = goal.spec.approvalRequiredFiles ?? [];
      if (controlTools.has(call.name)) return 'allow';
      if (call.name === 'get_diff') {
        if (!goal.spec.baseline || Object.keys(call.arguments ?? {}).length!==0) return 'deny';
        return protectedFiles.length ? 'ask' : 'allow';
      }
      if (mutations.has(call.name)) {
        const {path,beforeSha256,content,oldText,newText} = call.arguments ?? {};
        const create = call.name === 'create_file';
        const patch = call.name === 'apply_patch';
        const paths = create ? goal.spec.createFiles : [...goal.spec.writeFiles ?? [],...goal.spec.createFiles ?? []];
        if (!goal.spec.privateWorkspace || !paths?.includes(path) ||
            (!create && !/^[a-f0-9]{64}$/.test(beforeSha256 ?? '')) ||
            Object.keys(call.arguments).length !== (create ? 2 : patch ? 4 : 3) ||
            !(patch ? typeof oldText === 'string' && oldText.length && typeof newText === 'string' :
                typeof content === 'string' && Buffer.byteLength(content) <= 65536)) return 'deny';
        return !protectedFiles.includes(path) && goal.spec.preapprovedMutationFiles?.includes(path) ? 'allow' : 'ask';
      }
      if (!call.arguments || Object.keys(call.arguments).length !== 1) return 'deny';
      if (call.name === 'run_check') {
        const check = goal.spec.checks?.find(candidate=>candidate.id === call.arguments?.id);
        return !check || process.platform !== 'darwin' ? 'deny' :
          check.approvalRequired || protectedFiles.length ? 'ask' : 'allow';
      }
      if (call.name !== 'read_file' || ![...goal.spec.readFiles,...goal.spec.createFiles ?? []].includes(call.arguments?.path)) return 'deny';
      return protectedFiles.includes(call.arguments.path) ? 'ask' : 'allow';
    },
    prepare: call => mutations.has(call.name) ? plannedMutation(project,call) : null,
    async tool(goal,call,key,signal,intent) {
      let published = false;
      try {
        let item;
        if (mutations.has(call.name)) {
          const {path,beforeHash,afterHash,content} = intent ?? await plannedMutation(project,call);
          const create = beforeHash === null;
          const target = await safePath(project,path,{missing:create});
          const candidate = create ? stagedCreation(target,key) : await mkdtemp(join(dirname(target),'.goal-write-'));
          if (create) await mkdir(candidate,{mode:0o700});
          try {
            const replacement = join(candidate,'replacement');
            const mode = create ? 0o644 : (await stat(target)).mode & 0o777;
            await writeFile(replacement,content,{flag:'wx',mode});
            await chmod(replacement,mode);
            const handle = await open(replacement,'r');
            try { await handle.sync(); } finally { await handle.close(); }
            signal.throwIfAborted();
            if (((await maybeEvidence(project,path))?.sha256 ?? null) !== beforeHash)
              throw Error('Workspace file changed before mutation');
            if (create) await link(replacement,target);
            else await rename(replacement,target);
            published = true;
          } finally { await rm(candidate,{recursive:true,force:true}); }
          item = await fileEvidence(project,path);
          if (item.sha256 !== afterHash) throw Error('Mutation readback differs from checkpoint');
        } else if (call.name === 'get_diff') {
          const current=await workspaceSnapshot(project,{files:await filesForSnapshot(goal)});
          return {text:JSON.stringify(reviewChanges(goal.spec.baseline,current,rt.generateUnifiedPatch)),progress:false};
        } else if (call.name === 'run_check') {
          const check = goal.spec.checks.find(candidate=>candidate.id === call.arguments.id);
          const filesHash = await snapshot(goal);
          const scratch = await mkdtemp(join(tmpdir(),'pi-goal-check-'));
          try {
            let result;
            try {
              result = await runFile('/usr/bin/sandbox-exec',
                ['-p',sandboxProfile(project,[],scratch,goal.spec.dependencyRoots ?? []),...check.argv],
                {cwd:project,signal,timeout:60000,maxBuffer:65536,env:{
                  PATH:[dirname(check.argv[0]),'/usr/bin','/bin'].join(':'),HOME:scratch,TMPDIR:scratch,LANG:'en_US.UTF-8',
                }});
              item = {check:check.id,exitCode:0,stdout:result.stdout,stderr:result.stderr};
            } catch (error) {
              if (!Number.isInteger(error.code) || error.killed || error.signal) throw error;
              item = {check:check.id,exitCode:error.code,stdout:error.stdout,stderr:error.stderr};
            }
          } finally { await rm(scratch,{recursive:true,force:true}); }
          if (await snapshot(goal) !== filesHash) throw Error('Workspace changed while the check was running');
          item.filesHash = filesHash;
        } else item = await fileEvidence(project,call.arguments.path);
        const previous = goal.messages.some(message => {
          if (message.role !== 'toolResult' || message.toolName !== call.name || message.isError) return false;
          try {
            const prior = JSON.parse(message.content[0].text);
            return item.check ? prior.check === item.check && prior.exitCode === item.exitCode &&
              prior.filesHash === item.filesHash :
              prior.path === item.path && prior.sha256 === item.sha256;
          } catch { return false; }
        });
        return {text:JSON.stringify(item),progress:!previous};
      } catch(error) {
        if (published) throw error;
        return {text:error.message,isError:true};
      }
    },
    async reconcile(claim) {
      if (mutations.has(claim.call.name)) {
        const {path,beforeSha256,content} = claim.call.arguments;
        if (claim.call.name==='create_file' && claim.key) await recoverCreation(project,path,claim.key);
        const intent = claim.intent ?? (typeof content === 'string' ?
          {beforeHash:beforeSha256 ?? null,afterHash:digest(Buffer.from(content))} : null);
        if (!intent) return {state:'unknown'};
        const current = await maybeEvidence(project,path);
        if (current?.sha256 === intent.afterHash) return {state:'finished',text:JSON.stringify(current)};
        return {state:(current?.sha256 ?? null) === intent.beforeHash ? 'not_executed' : 'unknown'};
      }
      // Named checks can write only to a fresh scratch directory. The retried
      // check records a result only if its workspace snapshot is stable.
      return ['read_file','get_diff','run_check','complete_goal'].includes(claim.call.name) ?
        {state:'not_executed'} : {state:'unknown'};
    },
    async verify(goal, args) {
      if (!Array.isArray(args?.evidence) || !args.evidence.length ||
          typeof args.summary !== 'string' || !args.summary.trim())
        return {passed:false,reason:'Completion requires a summary and exact evidence'};
      if (args.evidence.some(item=>!goal.spec.criteria.some(criterion=>
        item?.path !== undefined ? criterion.path===item.path :
          item?.check !== undefined && criterion.check===item.check)))
        return {passed:false,reason:'Completion evidence must reference an acceptance criterion'};
      const outcomes = [];
      let currentFilesHash;
      for (const criterion of goal.spec.criteria) {
        if (criterion.check !== undefined) {
          const report = goal.messages.findLast(message => {
            if (message.role !== 'toolResult' || message.toolName !== 'run_check' || message.isError) return false;
            try { return JSON.parse(message.content[0].text).check === criterion.check; } catch { return false; }
          });
          const observed = report && JSON.parse(report.content[0].text);
          currentFilesHash ??= await snapshot(goal);
          outcomes.push({check:criterion.check,exitCode:observed?.exitCode,filesHash:observed?.filesHash,
            passed:observed?.exitCode === criterion.exitCode && observed.filesHash === currentFilesHash});
          continue;
        }
        try {
          const current = await fileEvidence(project,criterion.path);
          const acquired = goal.messages.some(message => message.role === 'toolResult' && !message.isError &&
            message.content?.some(part => part.text === JSON.stringify(current)));
          outcomes.push({path:current.path,sha256:current.sha256,passed:acquired &&
            !args.evidence.some(item => item?.path === current.path &&
              item.sha256 !== undefined && item.sha256 !== current.sha256) &&
            (criterion.contains === undefined || current.content.includes(criterion.contains)) &&
            (criterion.sha256 === undefined || current.sha256 === criterion.sha256)});
        } catch (error) { outcomes.push({path:criterion.path,passed:false,reason:error.message}); }
      }
      let artifact;
      if (goal.spec.baseline) {
        const paths = [...goal.spec.writeFiles ?? [],...goal.spec.createFiles ?? []];
        const current = await workspaceSnapshot(project,{files:await filesForSnapshot(goal),writable:paths});
        const filesHash = snapshotHash(current);
        const changes = reviewChanges(goal.spec.baseline,current,rt.generateUnifiedPatch);
        const changed = new Set(changes.map(change=>change.path));
        if (goal.spec.requireChanges) outcomes.push({requireChanges:true,passed:changed.size>0});
        for (const path of goal.spec.requiredChangedFiles ?? [])
          outcomes.push({requiredChangedFile:path,passed:changed.has(path)});
        for (const change of changes) {
          const observed = goal.messages.some(message => {
            if (message.role !== 'toolResult' || !mutations.has(message.toolName) || message.isError) return false;
            try {
              const value = JSON.parse(message.content[0].text);
              return value.path === change.path && value.sha256 === change.afterHash;
            } catch { return false; }
          });
          outcomes.push({change:change.path,passed:paths.includes(change.path) && observed});
        }
        const stable = !currentFilesHash || currentFilesHash === filesHash;
        outcomes.push({workspace:filesHash,passed:stable &&
          outcomes.filter(outcome => outcome.path).every(outcome=>current[outcome.path]?.hash===outcome.sha256)});
        artifact = {baselineHash:snapshotHash(goal.spec.baseline),filesHash,changes};
      }
      return {passed:outcomes.every(outcome => outcome.passed),outcomes,artifact,
        summary:args.summary.slice(0,4000)};
    },
  };
}

export async function goalCommand(cwd, command, args = []) {
  const project = await realpath(cwd);
  const rt = await loadRuntime();
  const folder = join(rt.root,'interactive-goals');
  await mkdir(folder,{recursive:true,mode:0o700});
  const store = openGoalRuntime(join(folder,'goals.sqlite'));
  try {
    let goal = store.latest(project);
    if (command === 'start') {
      if (args.length !== 1) throw Error('Usage: pi-code goal start SPEC.json');
      const spec = JSON.parse(await readFile(args[0],'utf8'));
      validateSpec(spec);
      const profile = spec.profile ?? rt.defaultProfile;
      const directory = spec.writeFiles?.length || spec.createFiles?.length || spec.checks?.length ?
        await mkdtemp(join(folder,'workspace-')) : null;
      try {
        const workspace = directory && await prepareWorkspace(project,{files:spec.readFiles,writable:spec.writeFiles},directory);
        for (const path of spec.createFiles ?? []) {
          if (await maybeEvidence(project,path)) throw Error('Creation path already exists in source: '+path);
          await mkdir(dirname(join(workspace.path,path)),{recursive:true});
        }
        goal = store.create(project,{...spec,profile,privateWorkspace:workspace?.path ?? null,
          dependencyRoots:workspace?.dependencyRoots ?? [],
          baseline:spec.writeFiles?.length || spec.createFiles?.length ? workspace.baseline : null});
      } catch (error) {
        if (directory) await rm(directory,{recursive:true,force:true});
        throw error;
      }
    } else if (!goal) {
      if (command === 'auto') return null;
      throw Error('No goal for this project');
    }
    if (command === 'status') {
      const {messages,pending,...status} = goal;
      const {baseline,...spec} = status.spec;
      status.spec = spec;
      return {...status,pendingCalls:pending.length,events:store.events(goal.id)};
    }
    if (command === 'result') {
      if (goal.status !== 'COMPLETED') throw Error('Verified completion is required');
      const event = store.events(goal.id).findLast(row=>row.kind==='verification_result');
      const result = event && JSON.parse(event.detail);
      if (!result?.passed) throw Error('No verified result found');
      return {goal:goal.id,project,status:goal.status,verificationSequence:event.sequence,...result};
    }
    if (command === 'pause' || command === 'cancel') return store.control(goal.id,command);
    if (command === 'approve') {
      if (args.length !== 1) throw Error('Supply the exact action ID');
      goal = store.control(goal.id,'approve',args[0]);
    }
    if (command === 'resume' && ['PAUSED','BLOCKED'].includes(goal.status))
      goal = store.control(goal.id,command);
    if (!['CREATED','IN_PROGRESS','VERIFYING'].includes(goal.status)) {
      if (command === 'auto') return null;
      return goal;
    }
    if (!['start','auto','resume','approve'].includes(command)) throw Error('Use goal start|status|resume|pause|approve|cancel');
    return await store.run(goal.id,await createGoalAdapter(rt,goal.spec.profile,goal.spec.privateWorkspace ?? project));
  } finally {store.close();}
}

export function goalSummary(goal) {
  if (!goal) return null;
  const {id,status,steps,tokens,cost,reportedTokens,reportedCost,unconfirmedUsage,reason,
    reservedTokens,releasedTokens,unconfirmedTokens,billedCost} = goal;
  return {id,status,steps,tokens,estimatedCost:cost,reportedTokens,reportedCost,unconfirmedUsage,reason,
    reservedTokens,releasedTokens,unconfirmedTokens,billedCost,heldTokens:goal.checkpoint?.reservation?.tokens ?? 0};
}
