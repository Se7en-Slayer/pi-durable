#!/usr/bin/env node
import {engineeringStandard} from '../server/engine/protocol.mjs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';
import {join,relative,sep,isAbsolute} from 'node:path';
import {readFile,realpath,stat} from 'node:fs/promises';

const receiptCli = fileURLToPath(new URL('../server/hermes-agent-teams/board_receipt.py', import.meta.url));
const requestId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const receiptLimit = 2 * 1024 * 1024;

function superviseReceipt(envelope, current, done) {
 const receipt = spawn('python3', ['-B', receiptCli, '--supervised-terminal'],
  {stdio:['pipe','pipe','ignore'], timeout:8000, killSignal:'SIGKILL'});
 receipt.stdin.on('error', () => {});
 receipt.stdin.write(JSON.stringify(envelope)+'\n');
 let pending = '', bytes = 0, stdout = '', failed = false;
 receipt.stdout.setEncoding('utf8').on('data', chunk => {
  bytes += Buffer.byteLength(chunk);
  if (bytes > receiptLimit) { failed = true; receipt.kill('SIGKILL'); return; }
  const lines = (pending + chunk).split('\n');
  pending = lines.pop();
  for (const line of lines) {
   if (line === 'pi-board-attest') receipt.stdin.write(current() ? 'yes\n' : 'no\n');
   else stdout += line+'\n';
  }
 });
 receipt.on('error', () => { failed = true; });
 receipt.once('close', code => done(!failed && current() && code !== null ? code : 2,
  !failed && current() && code !== null ? stdout + pending : '{"disposition":"receipt_unavailable"}\n'));
 return () => receipt.kill('SIGKILL');
}

// Launcher-local observation only. A ChildProcess object represents one spawn;
// a PID, argv or environment value does not. This is not a Board admission.
export function launchPiChild(executable, argv, {cwd, terminalSession, ...options}) {
 const child = spawn(executable, argv, {...options,cwd});
 let pid, generation;
 child.once('spawn', () => {
  if (Number.isSafeInteger(child.pid) && child.pid > 0) {
   pid = child.pid;
   // Launcher-issued spawn time in microseconds, captured before any Board lookup.
   generation = Math.trunc((performance.timeOrigin + performance.now()) * 1000);
  }
 });
 const retire = () => { pid = undefined; };
 child.once('exit', retire);
 child.once('error', retire);
 const launch = {
  child,
  observe(candidate) {
   if (pid === undefined || candidate !== child || child.pid !== pid ||
       child.exitCode !== null || child.signalCode !== null) return null;
   return {pid, cwd, generation};
  },
 };
 if (terminalSession && child.channel) {
  let cancelReceipt;
  const cancel = () => cancelReceipt?.();
  child.once('disconnect', cancel);
  child.once('exit', cancel);
  child.on('message', message => {
   if (!child.connected || !message) return;
   const observation = launch.observe(child);
   const matched = observation && message.session === terminalSession && message.cwd === cwd;
   if (message.type === 'pi-board-observe') {
    child.send({type:'pi-board-observation', request:message.request,
     observation:matched ? {...observation,session:terminalSession} : null}, () => {});
    return;
   }
   if (message.type !== 'pi-board-receipt' || typeof message.request !== 'string' ||
       !requestId.test(message.request)) return;
   const {request, goal, item, assignmentId, ownerSequence, args} = message;
   const send = (code, stdout) => {
    if (child.connected) child.send({type:'pi-board-result', request, code, stdout}, () => {});
   };
   if (!matched || cancelReceipt) {
    send(2, JSON.stringify({disposition:cancelReceipt?'receipt_busy':'stale_task_admission'})+'\n');
    return;
   }
   const requestFields = {goal, item, assignmentId, ownerSequence, args};
   if (Buffer.byteLength(JSON.stringify(requestFields)) > 32768) {
    send(2, '{"disposition":"invalid_receipt_request"}\n');
    return;
   }
   const current = () => child.connected && launch.observe(child)?.generation === observation.generation;
   try {
    cancelReceipt = superviseReceipt({...requestFields, ...observation, session:terminalSession, parent:process.pid},
     current, (code, stdout) => { cancelReceipt = undefined; send(code, stdout); });
   } catch {
    send(2, '{"disposition":"receipt_unavailable"}\n');
   }
  });
 }
 return launch;
}

if (import.meta.main) {
let args=process.argv.slice(2);
const denySkills = process.env.PI_DURABLE_DENY_SKILLS === '1' || args.some(arg => arg === '--no-skills' || arg === '-ns');
const configuredSkills = process.env.PI_DURABLE_ALLOWED_SKILLS;
const cwd = await realpath(process.cwd());
if (args[0] === 'goal') {
 const {goalCommand,goalSummary}=await import('../server/goal-cli.mjs');
 const [,command='status',...parameters]=args;
 const goal=await goalCommand(cwd,command,parameters);
 console.log(JSON.stringify(['status','result'].includes(command)?goal:goalSummary(goal),null,2));
} else {
const projectPath = relative(join(homedir(),'Projects'), cwd);
const underProjects = projectPath !== '..' && !projectPath.startsWith('..'+sep) && !isAbsolute(projectPath);
const restricted = underProjects || denySkills || configuredSkills !== undefined;
const skillArgs = [];
if (restricted) {
  const resourceFlag = /^(?:--skill|--extension|-e|--prompt-template)(?:=|$)/;
  if (args.some(arg => resourceFlag.test(arg))) {
    console.error('Host policy denies caller-supplied resource paths in restricted sessions.');
    process.exit(1);
  }
  for (const id of new Set((denySkills ? '' : configuredSkills ?? '').split(',').filter(Boolean))) {
    if (id === 'unlazy') continue; // Resolved once from the mandatory canonical location below.
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw Error('Invalid allowed skill identifier');
    const matches = [];
    for (const dir of ['.agents','.codex']) {
      const path = join(homedir(),dir,'skills',id,'SKILL.md');
      try {
        if (await realpath(path) !== path || !(await stat(path)).isFile()) throw Error('Allowed skill must be a canonical regular file');
        matches.push(path);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (matches.length !== 1) throw Error('Allowed skill must resolve uniquely: '+id);
    skillArgs.push('--skill', matches[0]);
    console.error('Host approved skill: '+id);
  }
}
// Do not resolve the .codex alias separately or let it select another package.
const unlazyDir = join(await realpath(homedir()),'.agents','skills','unlazy');
const unlazySkill = join(unlazyDir,'SKILL.md');
let hasUnlazy = false;
try {
  hasUnlazy = await realpath(unlazySkill) === unlazySkill && (await stat(unlazySkill)).isFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const teamWorker=args[0]==='--team-role';
if(teamWorker){
 try{
  const {teamModelArgs}=await import('../server/profiles.mjs');
  let config={};
  try{config=JSON.parse(await readFile(join(homedir(),'.config/pi-durable/runtime.json'),'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  args=teamModelArgs(args,config);
  if(args[1]==='openai'){
   throw Error('Set the selected Pi team role to an openai-codex model to use its ChatGPT subscription.');
  }
 }catch(error){
  console.error(`Cannot select team model: ${error.message}`);
  process.exit(1);
 }
}
// Keep existing explicit desk controls compatible; ordinary CLI operation is backend-only.
if(args.length===1&&['--ops','--ops-status'].includes(args[0])){
 const script=join(homedir(),'.local/share/pi-code/desk-start.py');
 const child=spawn('python3',[script,args[0]==='--ops'?'--open':'--status'],{stdio:'inherit'});
 child.on('error',()=>{console.error('Desk helper unavailable. Run node server/main.mjs from the installation.');process.exitCode=1;});
 child.on('exit',code=>{process.exitCode=code??1;});
}else{
 const cli=fileURLToPath(new URL('./bundle/cli.js',import.meta.resolve('@earendil-works/pi-coding-agent')));
 const extension=fileURLToPath(new URL('../extensions/ops.js',import.meta.url));
 const extensionNames=['team-receipt.ts'];
 if (!teamWorker && !args.some(arg => arg === '--session-id' || arg === '--no-extensions'))
  extensionNames.push('goal-runtime.js');
 if(teamWorker && !restricted)extensionNames.push('pstack-swe.js');
 const teamExtensions=extensionNames.flatMap(name=>['--extension',fileURLToPath(new URL('../extensions/'+name,import.meta.url))]);
 const fast=args.length===1&&['--version','-v','-V','--help','-h'].includes(args[0]);
 const allowedReads = skillArgs.filter(value=>value !== '--skill').map(path=>`(require-not (literal ${JSON.stringify(path)}))`);
 if (hasUnlazy) allowedReads.push(`(require-not (subpath ${JSON.stringify(unlazyDir)}))`);
 const profile = `(version 1)(allow default)(deny file-read-data (require-all (regex #"/(SKILL[.]md|skills/.+[.]md)$") ${allowedReads.join(' ')}))`;
 if(restricted && process.platform!=='darwin')throw Error('Restricted skill reads require the macOS sandbox');
 const executable = restricted ? '/usr/bin/sandbox-exec' : process.execPath;
 const prefix = restricted ? ['-p',profile,process.execPath] : [];
 const hasStandard = args.some((arg,i) => arg === '--append-system-prompt' && args[i+1] === engineeringStandard);
 const sessionArg = args.findIndex(arg => arg === '--session' || arg === '--session-id');
 const requestedSession = sessionArg >= 0 ? args[sessionArg+1] : null;
 const terminalSession = process.stdin.isTTY && process.stdout.isTTY &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestedSession ?? '') ? requestedSession : undefined;
 const launch=launchPiChild(executable,[...prefix,cli,...(underProjects&&!fast&&!hasStandard?['--append-system-prompt',engineeringStandard]:[]),...(restricted?['--no-skills','--no-extensions','--no-prompt-templates',...skillArgs]:[]),...(!fast&&hasUnlazy?['--skill',unlazySkill]:[]),...(fast?[]:['--extension',extension]),...teamExtensions,...args],{cwd,terminalSession,stdio:terminalSession?['inherit','inherit','inherit','ipc']:'inherit',env:{...process.env,...(restricted?{PI_DURABLE_DENY_ROLE_SKILLS:'1'}:{}),...(denySkills?{PI_DURABLE_DENY_SKILLS:'1'}:{}),PI_TELEMETRY:'0',PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR??join(homedir(),'.local/share/pi-coding-agent')}});
 const {child}=launch;
 for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>{
  if(launch.observe(child))child.kill(signal);
 });
 child.on('error',()=>{console.error('Could not launch the pinned coding agent. Run npm ci in the installation.');process.exitCode=1;});
 child.on('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);});
}
}
}
