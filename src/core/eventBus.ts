import { EventEmitter } from 'node:events';
import type {
  ChatMessageEvent,
  CommunityEvent,
  DashboardBroadcast,
  LivestreamStatusEvent,
} from '../types.js';

export interface AppEvents {
  'kick:chat': [ChatMessageEvent];
  'kick:community': [CommunityEvent];
  'kick:livestream': [LivestreamStatusEvent];
  'dashboard:broadcast': [DashboardBroadcast];
}

/**
 * Central typed event bus connecting Kick webhooks, internal modules, and the live Dashboard/OBS overlay.
 */
export class CoreEventBus extends EventEmitter {
  emitEvent<K extends keyof AppEvents>(event: K, ...args: AppEvents[K]): boolean {
    return super.emit(event, ...args);
  }

  onEvent<K extends keyof AppEvents>(event: K, listener: (...args: AppEvents[K]) => void): this {
    return super.on(event, listener);
  }

  broadcast(type: DashboardBroadcast['type'], payload: unknown): void {
    this.emitEvent('dashboard:broadcast', {
      type,
      payload,
      timestamp: new Date().toISOString(),
    });
  }
}
