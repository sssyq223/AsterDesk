import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as shared from '@asterdesk/shared';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../../src/components/ReminderFollowUpActions.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
});
export const followUpActions = {};
runInNewContext(compiled.outputText, {
  exports: followUpActions, require: id => id === '@asterdesk/shared' ? shared : require(id), Date,
});
