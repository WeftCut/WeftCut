import { afterEach, expect, it, vi } from 'vitest';
import { admitExport } from './exportAdmission';
import type { ExportAdmission, ExportResourceBlock } from '../shared/export-resources';
const request={id:'test',options:[1080,890],nativeEncoder:true};
const blocked: ExportResourceBlock={kind:'blocked',reason:'busy',requestedMiB:890,availableMiB:600,workMiB:921,revision:4,holders:[{kind:'proxy',media_id:'m-1',mib:900,threads:1}]};
/** No reading of host memory: the alone rungs are skipped, as on a host whose
 * memory cannot be read. */
function setup() { const leave=vi.fn(); return {tryPlan:vi.fn<(options: number[], nativeEncoder: boolean, aloneMiB?: number) => ExportAdmission>().mockReturnValue(blocked),spare:vi.fn<() => Promise<number|null>>().mockResolvedValue(null),wait:vi.fn(),waiting:vi.fn(),release:vi.fn(),leave,queue:vi.fn(()=>leave)}; }
afterEach(() => { vi.useRealTimers(); });
it('waits on the rejection revision and acquires only after a release', async () => {
  const deps=setup(); deps.tryPlan.mockReturnValueOnce(blocked).mockReturnValue({kind:'admitted',id:12,index:1});
  deps.wait.mockResolvedValue(undefined);
  expect(await admitExport(request,deps,new AbortController().signal)).toMatchObject({id:12,index:1});
  expect(deps.wait).toHaveBeenCalledExactlyOnceWith(4);
  expect(deps.waiting).toHaveBeenCalledExactlyOnceWith(blocked);
  expect(deps.queue).toHaveBeenCalledOnce(); expect(deps.leave).toHaveBeenCalledOnce();
});
it('an immediate admission never enters the queue', async () => {
  const deps=setup(); deps.tryPlan.mockReturnValue({kind:'admitted',id:3,index:0});
  await admitExport(request,deps,new AbortController().signal);
  expect(deps.queue).not.toHaveBeenCalled();
});
it('has no deadline: a block that clears after a long wait admits, queued once throughout', async () => {
  vi.useFakeTimers();
  const deps=setup(); let rounds=0;
  // Each native wait is bounded (15 s) and resolves without a change; the
  // proxy build holding the budget takes ten minutes.
  deps.wait.mockImplementation(() => new Promise<void>(resolve => setTimeout(resolve, 15_000)));
  deps.tryPlan.mockImplementation(() => ++rounds > 40 ? {kind:'admitted',id:7,index:0} : blocked);
  let settled=false;
  const pending=admitExport(request,deps,new AbortController().signal).finally(() => { settled=true; });
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(settled).toBe(false); expect(deps.leave).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await pending).toMatchObject({id:7,index:0});
  expect(deps.queue).toHaveBeenCalledOnce(); expect(deps.leave).toHaveBeenCalledOnce();
});
it('a permanently unfit plan fails immediately without waiting or queueing', async () => {
  const deps=setup(); deps.tryPlan.mockReturnValue({...blocked,reason:'budget-too-small'});
  await expect(admitExport(request,deps,new AbortController().signal)).rejects.toThrow('budget-too-small');
  expect(deps.wait).not.toHaveBeenCalled(); expect(deps.queue).not.toHaveBeenCalled();
});
it('a plan that becomes unfit while queued refuses and leaves the queue', async () => {
  const deps=setup(); deps.wait.mockResolvedValue(undefined);
  deps.tryPlan.mockReturnValueOnce(blocked).mockReturnValue({...blocked,reason:'budget-too-small'});
  await expect(admitExport(request,deps,new AbortController().signal)).rejects.toThrow('budget-too-small');
  expect(deps.leave).toHaveBeenCalledOnce();
});
it('cancel interrupts an outstanding native wait without starting more work and leaves the queue', async () => {
  vi.useFakeTimers();
  const deps=setup(); deps.wait.mockReturnValue(new Promise(()=>{})); const controller=new AbortController();
  const pending=admitExport(request,deps,controller.signal); const rejected=expect(pending).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(deps.leave).not.toHaveBeenCalled();
  controller.abort();
  await rejected; expect(deps.tryPlan).toHaveBeenCalledTimes(1);
  expect(deps.queue).toHaveBeenCalledOnce(); expect(deps.leave).toHaveBeenCalledOnce();
});
it('a throwing wait leaves the queue', async () => {
  const deps=setup(); deps.wait.mockRejectedValue(new Error('native gone'));
  await expect(admitExport(request,deps,new AbortController().signal)).rejects.toThrow('native gone');
  expect(deps.leave).toHaveBeenCalledOnce();
});
it('cancellation racing admission returns the newly acquired reservation', async () => {
  const deps=setup(), controller=new AbortController();
  deps.tryPlan.mockImplementation(()=>{controller.abort(); return {kind:'admitted',id:12,index:0};});
  await expect(admitExport(request,deps,controller.signal)).rejects.toThrow();
  expect(deps.release).toHaveBeenCalledExactlyOnceWith(12);
});

const tooLarge: ExportResourceBlock={...blocked,reason:'budget-too-small'};
const lean={...request,lean:[700,610]};
/** The rungs asked of the ledger, in order: the plan sizes and the host memory an alone attempt was given. */
const asked=(deps: ReturnType<typeof setup>) => deps.tryPlan.mock.calls.map(([options,,alone]) => [options[0],alone]);
it('an export too large for the working allowance is admitted alone, against what the host can spare', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(3000.7);
  deps.tryPlan.mockImplementation((_options,_native,alone) => alone === undefined ? tooLarge : {kind:'admitted',id:5,index:1});
  expect(await admitExport(request,deps,new AbortController().signal)).toEqual({id:5,index:1,alone:true,lean:false});
  expect(asked(deps)).toEqual([[1080,undefined],[1080,3000]]);
  expect(deps.queue).not.toHaveBeenCalled(); expect(deps.wait).not.toHaveBeenCalled();
});
it('steps down in order: as asked, as asked alone, low-memory, low-memory alone', async () => {
  for (const [admitAt, rung] of [[2,{alone:false,lean:true}],[3,{alone:true,lean:true}]] as const) {
    const deps=setup(); deps.spare.mockResolvedValue(2000);
    deps.tryPlan.mockImplementation(() => deps.tryPlan.mock.calls.length > admitAt ? {kind:'admitted',id:9,index:0} : tooLarge);
    expect(await admitExport(lean,deps,new AbortController().signal)).toEqual({id:9,index:0,...rung});
    expect(asked(deps)).toEqual([[1080,undefined],[1080,2000],[700,undefined],[700,2000]].slice(0,admitAt+1));
    expect(deps.spare).toHaveBeenCalledOnce();
  }
});
it('refuses only when no rung admits, with what the host could spare, and never queues for it', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(500);
  deps.tryPlan.mockImplementation((_options,_native,alone) => alone === undefined ? tooLarge : {...tooLarge,availableMiB:alone,alone:true});
  const failure=await admitExport(lean,deps,new AbortController().signal).then(() => null,(e: unknown) => String(e));
  expect(failure).toContain('"reason":"budget-too-small"'); expect(failure).toContain('"alone":true'); expect(failure).toContain('"availableMiB":500');
  expect(deps.tryPlan).toHaveBeenCalledTimes(4);
  expect(deps.wait).not.toHaveBeenCalled(); expect(deps.queue).not.toHaveBeenCalled();
});
it('a rung that is only busy is waited on, not stepped past', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(2000); deps.wait.mockResolvedValue(undefined);
  const otherExport: ExportResourceBlock={...blocked,alone:true,revision:8};
  let released=false;
  deps.wait.mockImplementation(async () => { released=true; });
  deps.tryPlan.mockImplementation((_options,_native,alone) => alone === undefined ? tooLarge : released ? {kind:'admitted',id:4,index:0} : otherExport);
  expect(await admitExport(lean,deps,new AbortController().signal)).toEqual({id:4,index:0,alone:true,lean:false});
  expect(asked(deps)).toEqual([[1080,undefined],[1080,2000],[1080,undefined],[1080,2000]]);
  expect(deps.waiting).toHaveBeenCalledExactlyOnceWith(otherExport); expect(deps.wait).toHaveBeenCalledExactlyOnceWith(8);
  expect(deps.spare).toHaveBeenCalledTimes(2);
  expect(deps.leave).toHaveBeenCalledOnce();
});
it('with no reading of host memory nothing runs alone', async () => {
  const deps=setup();
  deps.tryPlan.mockImplementation(options => options[0] === 700 ? {kind:'admitted',id:2,index:1} : tooLarge);
  expect(await admitExport(lean,deps,new AbortController().signal)).toEqual({id:2,index:1,alone:false,lean:true});
  expect(asked(deps)).toEqual([[1080,undefined],[700,undefined]]);
});
it('a host with less free than its reserve spares nothing', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(-300);
  deps.tryPlan.mockReturnValue(tooLarge);
  await expect(admitExport(request,deps,new AbortController().signal)).rejects.toThrow('budget-too-small');
  expect(asked(deps)).toEqual([[1080,undefined],[1080,0]]);
});
it('cancel interrupts the reading of host memory before another rung is asked', async () => {
  const deps=setup(), controller=new AbortController();
  deps.tryPlan.mockReturnValue(tooLarge); deps.spare.mockReturnValue(new Promise(() => {}));
  const pending=admitExport(lean,deps,controller.signal); const rejected=expect(pending).rejects.toThrow();
  await Promise.resolve(); controller.abort(); await rejected;
  expect(deps.tryPlan).toHaveBeenCalledTimes(1);
});

const editorHolds: ExportResourceBlock={kind:'blocked',reason:'busy',requestedMiB:918,availableMiB:905,workMiB:921,revision:6,holders:[{kind:'editor',mib:16,threads:0}]};
it('a plan only the editor\'s leases keep out of the allowance runs alone instead of waiting for them', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(3000); deps.wait.mockRejectedValue(new Error('waited for the editor'));
  deps.tryPlan.mockImplementation((_options,_native,alone) => alone === undefined ? editorHolds : {kind:'admitted',id:7,index:1});
  expect(await admitExport(lean,deps,new AbortController().signal)).toEqual({id:7,index:1,alone:true,lean:false});
  expect(asked(deps)).toEqual([[1080,undefined],[1080,3000]]);
  expect(deps.queue).not.toHaveBeenCalled(); expect(deps.wait).not.toHaveBeenCalled();
});
it('waits for the editor\'s leases when the host cannot take the export alone: not refused, not stepped down', async () => {
  for (const spare of [500, null]) {
    const deps=setup(); deps.spare.mockResolvedValue(spare);
    let released=false;
    deps.wait.mockImplementation(async () => { released=true; });
    deps.tryPlan.mockImplementation((_options,_native,alone) => alone !== undefined ? {...tooLarge,availableMiB:alone,alone:true}
      : released ? {kind:'admitted',id:8,index:0} : editorHolds);
    expect(await admitExport(lean,deps,new AbortController().signal)).toEqual({id:8,index:0,alone:false,lean:false});
    expect(asked(deps).map(([size]) => size)).not.toContain(700);
    expect(deps.waiting).toHaveBeenCalledExactlyOnceWith(editorHolds); expect(deps.wait).toHaveBeenCalledExactlyOnceWith(6);
  }
});
it('a budget another holder\'s end would clear is waited on beside the editor\'s leases, never taken alone', async () => {
  const deps=setup(); deps.spare.mockResolvedValue(3000);
  const proxyHolds: ExportResourceBlock={...editorHolds,requestedMiB:890,holders:[{kind:'proxy',media_id:'m-1',mib:600,threads:1},{kind:'editor',mib:16,threads:0}]};
  let released=false;
  deps.wait.mockImplementation(async () => { released=true; });
  deps.tryPlan.mockImplementation(() => released ? {kind:'admitted',id:3,index:0} : proxyHolds);
  expect(await admitExport(request,deps,new AbortController().signal)).toEqual({id:3,index:0,alone:false,lean:false});
  expect(asked(deps)).toEqual([[1080,undefined],[1080,undefined]]);
  expect(deps.spare).not.toHaveBeenCalled();
});
