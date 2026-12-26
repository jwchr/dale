import { roadRouting, type RoadRequest } from './roadRouting';

const handle = roadRouting(answer => self.postMessage(answer));
self.onmessage = (event: MessageEvent<RoadRequest>) => { void handle(event.data); };
