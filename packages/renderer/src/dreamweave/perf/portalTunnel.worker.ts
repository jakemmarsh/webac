/**
 * DreamWeave perf (worker-drawn portal tunnel): the worker entry. Everything
 * it does is in portalTunnelWorkerEnv.ts (startTunnelWorker), which the tests
 * drive with a fake scope.
 */
import { startTunnelWorker, type TunnelWorkerScope } from './portalTunnelWorkerEnv.js';

startTunnelWorker(self as unknown as TunnelWorkerScope);
