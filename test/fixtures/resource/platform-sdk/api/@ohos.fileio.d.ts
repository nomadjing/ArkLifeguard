import { AsyncCallback } from './@ohos.base';
export function open(path: string): Promise<number>;
export function open(path: string, callback: AsyncCallback<number>): void;
export function open(path: string, flags: number, mode: number, callback: AsyncCallback<number>): void;
export function openSync(path: string): number; export function closeSync(fd: number): void;
