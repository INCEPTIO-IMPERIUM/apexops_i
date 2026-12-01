/**
 * What a socket sent, checked before anything reads it.
 *
 * Socket.IO delivers whatever the client put on the wire: nothing, `null`, a
 * string, or a function standing in for an acknowledgement. These events are open
 * to anonymous sockets (the SDK needs that), so a TypeScript annotation on a
 * handler argument is a wish, not a check.
 */

export const MAX_APP_NAME_LENGTH = 100;
export const MAX_APP_URL_LENGTH = 2048;

export type RegisterPayload = { clientType: 'monitor' } | { clientType: 'chat' } | { clientType: 'target-app'; appName: string; url: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const label = (value: unknown, maxLength: number): string => (typeof value === 'string' && value ? value.slice(0, maxLength) : 'Unknown');

/** `null` for anything that is not a registration this server knows. */
export function parseRegisterPayload(data: unknown): RegisterPayload | null {
    if (!isRecord(data)) return null;

    switch (data.clientType) {
        case 'monitor':
        case 'chat':
            return { clientType: data.clientType };
        case 'target-app':
            return {
                clientType: 'target-app',
                appName: label(data.appName, MAX_APP_NAME_LENGTH),
                url: label(data.url, MAX_APP_URL_LENGTH),
            };
        default:
            return null;
    }
}

/** The log entries worth relaying: objects only, at most `limit` of them looked at. */
export function parseLogEntries(data: unknown, limit: number): Record<string, unknown>[] {
    if (!isRecord(data) || !Array.isArray(data.logs)) return [];
    return data.logs.slice(0, limit).filter(isRecord);
}
