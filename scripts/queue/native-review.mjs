// Diagnostic evidence only. Text can never establish submission, retirement,
// Editor identity or permission to release a ticket.
import {nativeView} from './native-operation.mjs';

export function protocolFailure(errors){
  // Older one-shot clients only identified the error. Never copy raw
  // arguments, native receipts, arbitrary stderr or the original response.
  const hit=/^UnityCliError: Official command returned no valid JSON\.(?: \[command=(vm_[a-z0-9_]{1,96}|other), stdoutBytes=(\d{1,8}), exitCode=(-?\d{1,10}|null)\])?\r?$/m.exec(errors??'');
  if(!hit)return;
  let dialog;
  if(hit[1]==='vm_auto_editor_play_mode'&&hit[2]==='0'&&hit[3]==='18'){
    const details=errors.slice(hit.index+hit[0].length,hit.index+hit[0].length+8192);
    if(/\bstderrTail: ['"][^\r\n]*modal dialog is currently open/i.test(details))
      dialog=details.includes('Unrecoverable GPU device error!')?'fatal-gpu':'modal';
  }
  return {code:'cli_protocol_invalid',...(hit[1]?{command:hit[1],stdoutBytes:Number(hit[2]),
    exitCode:hit[3]==='null'?null:Number(hit[3]),...(dialog?{dialog}:{})}:{})};
}

const reasons={
  'editor-exited':'Original Editor exited during a native job. Check the original receipt and cleanup. Do not replay.',
  'player-exited':'Original Editor exited during a Player build. Keep the private receipt for verified retirement.',
  'fatal-gpu':'Play Mode returned no receipt. CLI reported a fatal GPU dialog. Verify the original Editor and cleanup before resolving.',
  modal:'Play Mode returned no receipt. CLI reported an open dialog. Inspect the original Editor before resolving.',
  'play-mode':'Play Mode returned no receipt. Verify the original transition and cleanup. Do not replay.',
  cleanup:'Native cleanup is unconfirmed. Check the original job and resource retirement.',
  'job-status':'Native job status is unconfirmed. Resume only the original receipt.',
  dispatch:'Native dispatch is unconfirmed. Check whether an original receipt exists. Do not replay.'
};

export function nativeFailure(db,id,errors){
  const operation=nativeView(db,id);
  if(['player-exited','editor-exited'].includes(operation?.status))return reasons[operation.status];
  if(operation)return operation.status==='cleanup'?reasons.cleanup:reasons['job-status'];
  const failure=protocolFailure(errors);
  if(failure?.command==='vm_auto_editor_play_mode'&&failure.stdoutBytes===0)
    return reasons[failure.dialog??'play-mode'];
  return reasons.dispatch;
}

export function nativeAdvice(row,mine,live){
  const nativeIssue=Object.keys(reasons).find(key=>row.reason===reasons[key]);
  const play=['fatal-gpu','modal','play-mode'].includes(nativeIssue);
  const hint=nativeIssue==='player-exited'?'verify-interrupted-player':play?'verify-play-transition':nativeIssue==='dispatch'?'verify-native-dispatch':
    nativeIssue==='cleanup'?'verify-native-cleanup':'verify-native-job';
  if(!mine)return {nativeIssue,hint};
  const nativeRecovery=live?'Wait for the original worker and its saved receipt. Do not retry or release.':
    nativeIssue==='player-exited'?'Reopen only the affected project under the original ticket. Wait for saved idle Edit Mode. '+
      'Use resolve '+row.id+' --verified --player-receipt <absolute private receipt>. No replay. The build remains failed.':
    play?'Check the original Editor log, PID, Play state and any earlier job and cleanup receipts. '+
      'No poll is recorded for this transition. Do not reuse a previous receipt, cancel a different job or resend Play. '+
      'Verify all affected Editors and the original listener before resolve --verified as failed. Unknown outcome stays in review.':
    'Check the original saved receipt. For a job, read vm_job_status with the same identity. '+
    (nativeIssue==='cleanup'?'Do not cancel cleanup. ':
      'Only the holder may request vm_auto_jobs_cancel (jobs/cancel) for their own pending cancellable work. ')+
    'Confirm succeeded, failed, canceled, cancelled or interrupted on the original poll. '+
    'Verify cleanup and restore only your own Play before resolve --verified. Unknown outcome stays in review.';
  return {nativeIssue,hint,nativeRecovery};
}
