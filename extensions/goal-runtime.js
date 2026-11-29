import { goalCommand, goalSummary } from '../server/goal-cli.mjs';

export default function registerGoalRuntime(pi) {
  let running;
  function launch(cwd, command, args, ui) {
    if (running) throw Error('A goal is already running in this terminal');
    running = goalCommand(cwd,command,args).then(goal => {
      if (goal) ui.notify(JSON.stringify(goalSummary(goal)),goal.status === 'COMPLETED' ? 'info' : 'warning');
    }).catch(error => ui.notify('Goal runtime: ' + error.message,'warning')).finally(() => {running = undefined;});
  }
  pi.on('session_start', (_event,ctx) => {
    if (ctx.hasUI && ctx.isProjectTrusted() && !running) launch(ctx.cwd,'auto',[],ctx.ui);
  });
  pi.on('input', (event,ctx) => {
    if (running && event.source === 'interactive') {
      ctx.ui.notify('A goal is running. Use /goal status or pause before starting unrelated work.','info');
      return {action:'handled'};
    }
  });
  pi.registerCommand('goal', {
    description:'Manage a persistent Pi Durable goal',
    handler:async (input,ctx) => {
      if (!ctx.hasUI || !ctx.isProjectTrusted()) throw Error('A trusted interactive terminal is required');
      const [command,...args] = input.trim().split(/\s+/);
      if (['start','resume','approve'].includes(command)) launch(ctx.cwd,command,args,ctx.ui);
      else if (['status','pause','cancel'].includes(command))
        ctx.ui.notify(JSON.stringify(goalSummary(await goalCommand(ctx.cwd,command,args))),'info');
      else throw Error('Use /goal start SPEC.json, status, pause, resume, approve ACTION_ID, or cancel');
    },
  });
}
