'use strict';
/**
 * A minimal stand-in for the `vscode` module.
 *
 * Enough of the API to load the extension outside VS Code: activate it, drive the
 * preview panel, and capture the diagnostics it publishes. Harnesses install it by
 * intercepting `Module._load`, so `require('vscode')` resolves here.
 *
 * Only what the extension actually calls is implemented. Add to it rather than
 * reaching for a mocking library — there are no dependencies in this repository.
 */
const calls = [];
const rec = (n) => (...a) => { calls.push(n); return undefined; };
class EventEmitter { constructor(){this.event=(fn)=>({dispose(){}});} fire(){} dispose(){} }
class Uri { constructor(p){this.fsPath=p;this.scheme='file';} static file(p){return new Uri(p);} toString(){return 'file://'+this.fsPath;} }
class Position { constructor(l,c){this.line=l;this.character=c;} translate(a,b){return new Position(this.line+(a||0),this.character+(b||0));} }
class Range { constructor(a,b,c,d){
  if (typeof a === 'number') { this.start=new Position(a,b); this.end=new Position(c,d); }
  else { this.start=a; this.end=b; } } }
class Selection extends Range {}
class Diagnostic { constructor(r,m,s){this.range=r;this.message=m;this.severity=s;} }
class RelativePattern { constructor(f,p){this.base=f;this.pattern=p;} }
const settings = {
  roots: [], qtInstallDocs: '', configVars: {}, excludeGlobs: [], maxConfigFiles: 4000,
  updateDelay: 300, scrollSync: true, showUnsupported: true, showTopicHeaders: true,
  includeInternal: true, diagnostics: 'warnings',
};
module.exports = {
  __calls: calls,
  EventEmitter, Uri, Position, Range, Selection, Diagnostic, RelativePattern,
  DiagnosticSeverity: { Error:0, Warning:1, Information:2, Hint:3 },
  ViewColumn: { One:1, Beside:2 },
  ProgressLocation: { Window:10, Notification:15 },
  TextEditorRevealType: { InCenterIfOutsideViewport:2 },
  workspace: {
    workspaceFolders: [{ uri: Uri.file('/tmp/ws'), name:'ws' }],
    textDocuments: [],
    getConfiguration: () => ({ get: (k) => settings[k] }),
    getWorkspaceFolder: () => ({ uri: Uri.file('/tmp/ws'), name:'ws' }),
    findFiles: async () => [],
    createFileSystemWatcher: () => ({ onDidCreate(){}, onDidDelete(){}, onDidChange(){}, dispose(){} }),
    onDidChangeTextDocument: () => ({dispose(){}}),
    onDidOpenTextDocument: () => ({dispose(){}}),
    onDidCloseTextDocument: () => ({dispose(){}}),
    onDidDeleteFiles: () => ({dispose(){}}),
    onDidRenameFiles: () => ({dispose(){}}),
    onDidChangeConfiguration: () => ({dispose(){}}),
    openTextDocument: async () => ({}),
  },
  window: {
    activeTextEditor: undefined, visibleTextEditors: [],
    createWebviewPanel: () => ({ webview:{ onDidReceiveMessage(){}, asWebviewUri:(u)=>u, cspSource:'x', postMessage(){} }, onDidDispose(){}, reveal(){}, dispose(){} }),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    withProgress: async (o, f) => f({ report(){} }, { isCancellationRequested:false }),
    onDidChangeActiveTextEditor: () => ({dispose(){}}),
    onDidChangeTextEditorSelection: () => ({dispose(){}}),
    showTextDocument: async () => ({}),
  },
  commands: {
    registered: [],
    registerCommand(name, fn){ module.exports.commands.registered.push(name); return {dispose(){}}; },
    executeCommand: async () => undefined,
  },
  languages: { createDiagnosticCollection: () => ({ set(){}, delete(){}, get:()=>[], dispose(){} }) },
};
