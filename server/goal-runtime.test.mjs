import assert from 'node:assert/strict';
import test from 'node:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createTwoFilesPatch } from 'diff';
import { openGoalRuntime } from './goal-runtime.mjs';
import { createGoalAdapter } from './goal-cli.mjs';
import { digest } from './workspace.mjs';

const action = (name, args = {}) => ({type:'toolCall',name,arguments:args,id:name});
const reply = (...content) => ({role:'assistant',timestamp:1,content,usage:{totalTokens:5,cost:{total:0.01}}});
const plain = () => reply({type:'text',text:'I think this is complete'});
function setup(t, config, responses, overrides = {}) {
  const folder = mkdtempSync(join(tmpdir(),'goal-runtime-'));
  const path = join(folder,'goals.sqlite');
  let store = openGoalRuntime(path);
  t.after(() => { store.close(); rmSync(folder,{recursive:true,force:true}); });
  const {id} = store.create(folder,{objective:'Verify two files',criteria:[{path:'a'},{path:'b'}],
    maxSteps:20,maxTokens:100,maxCost:1,maxMs:10000,...config});
  const executions = [];
  const adapter = {
    reserve:() => ({tokens:20,cost:0.1}),
    model:async () => { executions.push('model'); return responses.shift() ?? plain(); },
    tool:async (_,call) => { executions.push(call.name); return {text:'read',progress:true}; },
    policy:() => 'allow', verify:async () => ({passed:true}), reconcile:async () => ({state:'unknown'}),
    ...overrides,
  };
  return {id,path,adapter,executions,get store(){return store;},restart(){store.close();store=openGoalRuntime(path);}};
}

test('continues after prose and rejects false completion before verified completion',async t => {
  let checks = 0;
  const f = setup(t,{},[plain(),reply(action('complete_goal')),reply(action('read_file')),
    reply(action('complete_goal'))],{verify:async () => ({passed:++checks===2})});
  const result = await f.store.run(f.id,f.adapter);
  assert.equal(result.status,'COMPLETED');
  assert.deepEqual(f.executions,['model','model','model','read_file','model']);
  assert.equal(result.tokens,20);
  assert.equal(result.reservedTokens,80);
  assert.equal(result.releasedTokens,60);
  assert.equal(result.unconfirmedTokens,0);
  assert.equal(result.billedCost,null);
  assert.equal(f.store.events(f.id).filter(e=>e.kind==='verification_result').length,2);
});

test('approval dispatches the reserved action even at the step limit',async t => {
  const f=setup(t,{maxSteps:2},[reply(action('run_check',{id:'marker'}))],{policy:()=> 'ask'});
  const paused=await f.store.run(f.id,f.adapter);
  assert.equal(paused.status,'PAUSED');
  assert.equal(paused.steps,2);
  f.store.control(f.id,'approve',paused.approval.key);
  const result=await f.store.run(f.id,f.adapter);
  assert.equal(result.status,'BUDGET_EXHAUSTED');
  assert.deepEqual(f.executions,['model','run_check']);
  assert.equal(result.steps,2);
});

for (const [name,config,providerCalls] of [
  ['steps',{maxSteps:1},1], ['tokens',{maxTokens:19},0], ['cost',{maxCost:0.09},0],
]) test(name+' budget is reserved before work',async t => {
  const f = setup(t,config,[plain()]);
  assert.equal((await f.store.run(f.id,f.adapter)).status,'BUDGET_EXHAUSTED');
  assert.equal(f.executions.length,providerCalls);
});

test('persistent no-progress loop pauses even when prose differs',async t => {
  const f = setup(t,{},[]);
  assert.equal((await f.store.run(f.id,f.adapter)).status,'PAUSED');
  assert.equal(f.executions.length,3);
});

test('third identical tool never runs even with reordered keys',async t => {
  const f = setup(t,{},[reply(action('read_file',{a:1,b:2})),
    reply(action('read_file',{b:2,a:1})),reply(action('read_file',{a:1,b:2}))]);
  assert.equal((await f.store.run(f.id,f.adapter)).status,'PAUSED');
  assert.equal(f.executions.filter(x=>x==='read_file').length,2);
});

test('policy denial precedes execution and approval is bound to exact action',async t => {
  const f = setup(t,{},[reply(action('deny_me'),action('read_file')),reply(action('complete_goal'))],
    {policy:(_,call)=>call.name==='deny_me'?'deny':call.name==='read_file'?'ask':'allow'});
  const waiting = await f.store.run(f.id,f.adapter);
  assert.deepEqual(f.executions,['model']);
  assert.equal(waiting.status,'PAUSED');
  assert.throws(()=>f.store.control(f.id,'resume'),/exact/);
  assert.throws(()=>f.store.control(f.id,'approve','wrong'),/exact/);
  f.store.control(f.id,'approve',waiting.approval.key);
  assert.equal((await f.store.run(f.id,f.adapter)).status,'COMPLETED');
  assert.deepEqual(f.executions,['model','read_file','model']);
});

test('interrupted action stays fenced until adapter reconciles completion',async t => {
  const f = setup(t,{},[reply(action('external')),reply(action('complete_goal'))],
    {tool:async()=>{throw Error('transport interrupted');}});
  assert.equal((await f.store.run(f.id,f.adapter)).status,'BLOCKED');
  f.restart();
  f.store.control(f.id,'resume');
  assert.equal((await f.store.run(f.id,f.adapter)).status,'BLOCKED');
  f.store.control(f.id,'resume');
  f.adapter.reconcile=async claim=>({state:'finished', text:'Observed effect '+claim.key});
  const done=await f.store.run(f.id,f.adapter);
  assert.equal(done.status,'COMPLETED');
  assert.deepEqual(f.executions,['model','model']);
  assert.equal(done.messages.filter(x=>x.role==='toolResult' && x.toolName==='external').length,1);
});

test('live lease prevents competing executor and operator can pause in flight',async t => {
  let started;
  const entered = new Promise(resolve=>{started=resolve;});
  const f = setup(t,{},[],{model:async (_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('Interrupted')),{once:true});
    started();
  })});
  const running = f.store.run(f.id,f.adapter);
  await entered;
  await assert.rejects(f.store.run(f.id,f.adapter),/leased/);
  f.store.control(f.id,'pause');
  const keepAlive = setTimeout(()=>{},1000);
  try {assert.equal((await running).status,'PAUSED');} finally {clearTimeout(keepAlive);}
});

test('dead worker is recovered at its durable checkpoint without replaying completed work',async t => {
  const f = setup(t,{},[reply(action('complete_goal'))]);
  const source = String.raw`
    import {openGoalRuntime} from ${JSON.stringify(new URL('./goal-runtime.mjs',import.meta.url).href)};
    const [path,id]=process.argv.slice(1);
    const store=openGoalRuntime(path);
    let i=0;
    await store.run(id,{
      reserve:()=>({tokens:20,cost:0.1}),policy:()=> 'allow',
      model:async()=>({role:'assistant',content:[{type:'toolCall',name:'read'+ ++i,
        id:'step'+i,arguments:{}}],usage:{totalTokens:5,cost:{total:0.01}}}),
      tool:async(_,call)=>{
        if (call.name==='read1') return {text:'First step finished',progress:true};
        process.stdout.write('second checkpoint\n');
        return new Promise(()=>setInterval(()=>{},1000));
      },
    });
  `;
  const child=spawn(process.execPath,['--input-type=module','-e',source,f.path,f.id],
    {stdio:['ignore','pipe','inherit']});
  t.after(()=>{if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');});
  const exit=once(child,'exit');
  const [chunk] = await Promise.race([once(child.stdout,'data'),exit]);
  assert.match(String(chunk),/second checkpoint/);
  assert.equal(f.store.status(f.id).checkpoint.call.name,'read2');
  child.kill('SIGKILL');
  assert.equal((await exit)[1],'SIGKILL');
  f.restart();
  f.adapter.reconcile=async claim=>{
    assert.equal(claim.call.name,'read2');
    return {state:'finished',text:'Second step effect verified'};
  };
  const done=await f.store.run(f.id,f.adapter);
  assert.equal(done.status,'COMPLETED');
  assert.deepEqual(f.executions,['model']);
  assert.deepEqual(done.messages.filter(x=>x.role==='toolResult').map(x=>x.toolName),
    ['read1','read2','complete_goal']);
});

test('elapsed budget aborts an active provider deadline',async t => {
  const f=setup(t,{maxMs:25},[],{model:async (_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('Timed out')),{once:true});
  })});
  const keepAlive=setTimeout(()=>{},1000);
  try {
    const result=await f.store.run(f.id,f.adapter);
    assert.equal(result.status,'BUDGET_EXHAUSTED');
    assert.equal(f.store.events(f.id).filter(e=>e.kind==='model_claimed').length,1);
  } finally {clearTimeout(keepAlive);}
});

for (const [tool,status] of [['block_goal','BLOCKED'],['request_human','PAUSED']]) {
  test(tool+' records a distinct stop and resume preserves the checkpoint',async t => {
    const f=setup(t,{},[reply(action(tool,{reason:'Need exact owner decision'})),reply(action('complete_goal'))]);
    const waiting=await f.store.run(f.id,f.adapter);
    assert.equal(waiting.status,status);
    assert.equal(waiting.reason,'Need exact owner decision');
    f.restart(); f.store.control(f.id,'resume');
    const result=await f.store.run(f.id,f.adapter);
    assert.equal(result.status,'COMPLETED');
    assert.equal(result.tokens,10);
  });
}

test('write needs exact approval and recovery classifies old, new and unknown content',async t => {
  const root=mkdtempSync(join(tmpdir(),'goal-write-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'target.txt');
  writeFileSync(path,'old');
  const costs={input:0,output:0,cacheRead:0,cacheWrite:0};
  const adapter=await createGoalAdapter({profiles:{local:{maker:'local/mock'}},
    generateUnifiedPatch:(path,before,after)=>createTwoFilesPatch(path,path,before,after),
    loadModels:async()=>({getModel:()=>({contextWindow:4096,maxTokens:256,cost:costs})})},'local',root);
  const call=action('write_file',{path:'target.txt',beforeSha256:digest('old'),content:'verified new'});
  const observed=await adapter.tool({messages:[]},action('read_file',{path:'target.txt'}),
    'unused',AbortSignal.timeout(5000));
  const noChange={spec:{readFiles:['target.txt'],writeFiles:['target.txt'],
    baseline:{'target.txt':{hash:digest('old'),content:'old'}},criteria:[{path:'target.txt',contains:'old'}]},
    messages:[{role:'toolResult',toolName:'read_file',content:[{text:observed.text}]}]};
  const proof={summary:'Observed current source',evidence:[{path:'target.txt'}]};
  assert.equal((await adapter.verify(noChange,proof)).passed,true);
  noChange.spec.requireChanges=true;
  assert.equal((await adapter.verify(noChange,proof)).passed,false);
  delete noChange.spec.requireChanges;
  noChange.spec.requiredChangedFiles=['target.txt'];
  assert.equal((await adapter.verify(noChange,proof)).passed,false);
  const f=setup(t,{privateWorkspace:root,readFiles:['target.txt'],writeFiles:['target.txt'],
      baseline:{'target.txt':{hash:digest('old'),content:'old'}},criteria:[{path:'target.txt',contains:'verified new'}],
      requireChanges:true,requiredChangedFiles:['target.txt']},
    [reply(call),reply(action('complete_goal',{summary:'Verified edit',
      evidence:[{path:'target.txt',sha256:digest('verified new')}]}))],
    {policy:adapter.policy,tool:adapter.tool,verify:adapter.verify,reconcile:adapter.reconcile});
  assert.equal((await adapter.reconcile({call})).state,'not_executed');
  const paused=await f.store.run(f.id,f.adapter);
  assert.equal(paused.status,'PAUSED');
  assert.equal(readFileSync(path,'utf8'),'old');
  f.store.control(f.id,'approve',paused.approval.key);
  assert.equal((await f.store.run(f.id,f.adapter)).status,'COMPLETED');
  const verification=JSON.parse(f.store.events(f.id).findLast(e=>e.kind==='verification_result').detail);
  assert.equal(verification.artifact.changes[0].afterHash,digest('verified new'));
  assert.match(verification.artifact.changes[0].patch,/\+verified new/);
  assert.equal((await adapter.reconcile({call})).state,'finished');
  writeFileSync(path,'different edit');
  assert.equal((await adapter.reconcile({call})).state,'unknown');
  assert.equal(JSON.parse(f.store.events(f.id).findLast(e=>e.kind==='verification_result').detail)
    .artifact.changes[0].afterHash,digest('verified new'));
});

test('verified check cannot be reused after workspace content changes',
  {skip:process.platform!=='darwin'},async t => {
    const root=mkdtempSync(join(tmpdir(),'goal-check-drift-'));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const path=join(root,'evidence.txt');
    writeFileSync(path,'first marker');
    const adapter=await createGoalAdapter({profiles:{local:{maker:'local/mock'}},
      loadModels:async()=>({getModel:()=>({contextWindow:4096,maxTokens:256,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})})},'local',root);
    const goal={spec:{readFiles:['evidence.txt'],checks:[{id:'marker',
      argv:['/usr/bin/grep','-q','first marker','evidence.txt']}],criteria:[{check:'marker',exitCode:0}]},messages:[]};
    const call=action('run_check',{id:'marker'});
    goal.spec.approvalRequiredFiles=['evidence.txt'];
    goal.spec.baseline={};
    assert.equal(adapter.policy(goal,call),'ask');
    assert.equal(adapter.policy(goal,action('get_diff')),'ask');
    delete goal.spec.baseline;
    assert.equal((await adapter.reconcile({call})).state,'not_executed');
    const result=await adapter.tool(goal,call,'exact-key',AbortSignal.timeout(5000));
    assert.equal(result.isError,undefined);
    goal.messages.push({role:'toolResult',toolName:'run_check',content:[{text:result.text}]});
    const verification={summary:'Check ran',evidence:[{check:'marker'}]};
    assert.equal((await adapter.verify(goal,verification)).passed,true);
    writeFileSync(path,'changed after check');
    assert.equal((await adapter.verify(goal,verification)).passed,false);
  });

test('sandboxed checks can read the declared installed dependency root',
  {skip:process.platform!=='darwin'},async t => {
    const project=realpathSync(mkdtempSync(join(tmpdir(),'goal-check-workspace-')));
    const dependency=realpathSync(mkdtempSync(join(homedir(),'.pi-goal-dependency-test-')));
    for (const path of [project,dependency]) t.after(()=>rmSync(path,{recursive:true,force:true}));
    writeFileSync(join(project,'source'),'workspace');
    const marker=join(dependency,'marker');
    writeFileSync(marker,'dependency');
    const adapter=await createGoalAdapter({profiles:{local:{maker:'local/mock'}},
      loadModels:async()=>({getModel:()=>({contextWindow:4096,maxTokens:256,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})})},'local',project);
    const goal={spec:{readFiles:['source'],checks:[{id:'dependency',
      argv:['/usr/bin/grep','-q','dependency',marker]}]},messages:[]};
    const call=action('run_check',{id:'dependency'});
    const signal=AbortSignal.timeout(5000);
    assert.notEqual(JSON.parse((await adapter.tool(goal,call,'unused',signal)).text).exitCode,0);
    goal.spec.dependencyRoots=[dependency];
    assert.equal(JSON.parse((await adapter.tool(goal,call,'unused',signal)).text).exitCode,0);
  });

test('patch preserves conflicting edits and creation reconciles an interrupted publication',async t => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'goal-mutations-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'source'),'old value');
  const adapter=await createGoalAdapter({profiles:{local:{maker:'local/mock'}},
    loadModels:async()=>({getModel:()=>({contextWindow:4096,maxTokens:256,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0}})})},'local',root);
  const goal={spec:{privateWorkspace:root,readFiles:['source'],writeFiles:['source'],createFiles:['test'],
    preapprovedMutationFiles:['source','test']},messages:[]};
  const patch=action('apply_patch',{path:'source',beforeSha256:digest('old value'),oldText:'old',newText:'new'});
  assert.equal(adapter.policy(goal,patch),'allow');
  assert.equal(adapter.policy(goal,action('create_file',{path:'../other',content:'no'})),'deny');
  const intent=await adapter.prepare(patch);
  const signal=AbortSignal.timeout(5000);
  writeFileSync(join(root,'source'),'user edit');
  assert.equal((await adapter.tool(goal,patch,'unused',signal,intent)).isError,true);
  assert.equal(readFileSync(join(root,'source'),'utf8'),'user edit');
  writeFileSync(join(root,'source'),'old value');
  assert.equal((await adapter.reconcile({call:patch,intent})).state,'not_executed');
  assert.equal((await adapter.tool(goal,patch,'unused',signal,intent)).isError,undefined);
  assert.equal((await adapter.reconcile({call:patch,intent})).state,'finished');

  const key='2d130c32-3fb2-4e8d-a01e-3156f7cf1f88';
  const call=action('create_file',{path:'test',content:'regression'});
  const creation=await adapter.prepare(call);
  const staged=join(root,'.goal-create-'+key);
  mkdirSync(staged);
  writeFileSync(join(staged,'replacement'),'regression');
  linkSync(join(staged,'replacement'),join(root,'test'));
  assert.equal(statSync(join(root,'test')).nlink,2);
  assert.equal((await adapter.reconcile({call,key,intent:creation})).state,'finished');
  assert.equal(statSync(join(root,'test')).nlink,1);
  goal.spec.criteria=[{path:'test',contains:'regression'},{path:'source',contains:'new'}];
  const source=await adapter.tool(goal,action('read_file',{path:'source'}),'unused',signal);
  goal.messages.push({role:'toolResult',toolName:'read_file',content:[{text:source.text}]});
  assert.equal((await adapter.verify(goal,{summary:'Source only',evidence:[{path:'source'}]})).passed,false);
  assert.equal((await adapter.verify(goal,{summary:'Created test',evidence:[{path:'test'}]})).passed,false);
  const observed=await adapter.tool(goal,action('read_file',{path:'test'}),'unused',signal);
  goal.messages.push({role:'toolResult',toolName:'read_file',content:[{text:observed.text}]});
  assert.equal((await adapter.verify(goal,{summary:'Created test',evidence:[{path:'test'}]})).passed,true);
  assert.equal((await adapter.verify(goal,{summary:'Wrong digest',evidence:[{path:'test',sha256:digest('wrong')}]})).passed,false);
});

for (const boundary of ['before-write','after-write','after-check']) {
  test('SIGKILL '+boundary+' resumes the exact private-workspace action',
    {skip:boundary==='after-check' && process.platform!=='darwin'},async t => {
    const root=realpathSync(mkdtempSync(join(tmpdir(),'goal-kill-write-')));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const target=join(root,'source');
    writeFileSync(target,'old');
    const config={privateWorkspace:root,readFiles:['source'],writeFiles:['source'],
      preapprovedMutationFiles:['source']};
    const checking=boundary==='after-check';
    if (checking) {
      config.checks=[{id:'marker',argv:['/usr/bin/grep','-q','old','source']}];
      config.criteria=[{check:'marker',exitCode:0}];
    }
    const modelConfig={profiles:{local:{maker:'local/mock'}}};
    const model={contextWindow:4096,maxTokens:256,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
    const adapter=await createGoalAdapter({...modelConfig,loadModels:async()=>({getModel:()=>model})},'local',root);
    const call=checking ? action('run_check',{id:'marker'}) :
      action('apply_patch',{path:'source',beforeSha256:digest('old'),oldText:'old',newText:'new'});
    const f=setup(t,config,[reply(action('complete_goal'))],{
      ...adapter,reserve:()=>({tokens:20,cost:0.1}),
      model:async()=>reply(action('complete_goal',{summary:'Check passed',evidence:[{check:'marker'}]})),
      verify:checking ? adapter.verify : async()=>({passed:readFileSync(target,'utf8')==='new'}),
    });
    const program=`
      import {openGoalRuntime} from ${JSON.stringify(new URL('./goal-runtime.mjs',import.meta.url).href)};
      import {createGoalAdapter} from ${JSON.stringify(new URL('./goal-cli.mjs',import.meta.url).href)};
      const [db,id,project,boundary]=process.argv.slice(1);
      const adapter=await createGoalAdapter({...${JSON.stringify(modelConfig)},loadModels:async()=>
        ({getModel:()=>(${JSON.stringify(model)})})},'local',project);
      await openGoalRuntime(db).run(id,{...adapter,reserve:()=>({tokens:20,cost:0.1}),
        model:async()=>(${JSON.stringify(reply(call))}),async tool(...args){
          if(boundary!=='before-write') {
            const result=await adapter.tool(...args);
            if(result.isError) throw Error(result.text);
          }
          process.stdout.write('write boundary');
          return new Promise(()=>setInterval(()=>{},1000));
        }});
    `;
    const child=spawn(process.execPath,['--input-type=module','-e',program,f.path,f.id,root,boundary],
      {stdio:['ignore','pipe','inherit']});
    t.after(()=>{if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');});
    const exit=once(child,'exit');
    const [chunk]=await Promise.race([once(child.stdout,'data'),exit]);
    assert.match(String(chunk),/write boundary/);
    child.kill('SIGKILL');
    assert.equal((await exit)[1],'SIGKILL');
    const inode=statSync(target).ino;
    f.restart();
    const result=await f.store.run(f.id,f.adapter);
    assert.equal(result.status,'COMPLETED');
    assert.equal(readFileSync(target,'utf8'),checking?'old':'new');
    assert.equal(statSync(target).ino===inode,boundary!=='before-write');
    assert.equal(result.steps,4);
  });
}
