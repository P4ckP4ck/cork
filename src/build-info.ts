declare const __CORK_VERSION__: string | undefined;
declare const __CORK_BUILD_ID__: string | undefined;

export const CORK_VERSION =
  typeof __CORK_VERSION__ === 'string' && __CORK_VERSION__ ? __CORK_VERSION__ : 'dev';

export const CORK_BUILD_ID =
  typeof __CORK_BUILD_ID__ === 'string' && __CORK_BUILD_ID__ ? __CORK_BUILD_ID__ : 'dev';
