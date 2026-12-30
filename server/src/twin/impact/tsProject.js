import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { normalizeNewlines } from './lineDiff.js';
import { TS_EXTENSIONS, isSecretFile, isSecretPath, resolveInside, toPosix } from './sourceFiles.js';

/**
 * Wraps a TypeScript program over the repository. The type checker is what makes the dependency graph real:
 * it resolves import aliases, re-exports, CommonJS exports, shadowed names, class instances and property
 * accesses to the declaration they actually refer to, for both JavaScript and TypeScript sources.
 */

const COMPILER_OPTIONS = {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  jsx: ts.JsxEmit.Preserve,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  // Files without imports must not share one global scope, or same-named helpers would be linked together.
  moduleDetection: ts.ModuleDetectionKind.Force,
  strict: true,
  noImplicitAny: false,
  skipLibCheck: true,
  esModuleInterop: true,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
  experimentalDecorators: true,
  maxNodeModuleJsDepth: 0,
  types: [],
};

/**
 * Cloned repositories usually have no node_modules. Without React's types every hook returns `any` and nothing
 * read from a context or memo can be resolved, so a minimal typing of those generics is supplied when missing.
 */
const REACT_STUB = `
export type ReactNode = any;
export type FC<P = {}> = (props: P & { children?: ReactNode }) => any;
export type FunctionComponent<P = {}> = FC<P>;
export interface Context<T> { Provider: FC<{ value: T }>; Consumer: any; }
export interface RefObject<T> { current: T; }
export type Dispatch<A> = (value: A) => void;
export type SetStateAction<S> = S | ((previous: S) => S);
export function createContext<T>(defaultValue: T): Context<T>;
export function useContext<T>(context: Context<T>): T;
export function useState<S>(initial: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
export function useState<S = undefined>(): [S | undefined, Dispatch<SetStateAction<S | undefined>>];
export function useReducer(reducer: any, initial: any, init?: any): [any, any];
export function useMemo<T>(factory: () => T, deps: any): T;
export function useCallback<T>(callback: T, deps: any): T;
export function useRef<T>(initial: T): RefObject<T>;
export function useEffect(effect: () => any, deps?: any): void;
export function useLayoutEffect(effect: () => any, deps?: any): void;
export function memo<T>(component: T, equal?: any): T;
export function forwardRef(render: any): any;
export function lazy<T>(factory: () => Promise<{ default: T }>): T;
export const Suspense: any; export const Fragment: any; export const StrictMode: any; export const Component: any;
export const createElement: any; export const Children: any; export const cloneElement: any; export const isValidElement: any;
export function useId(): string; export const useTransition: any; export const useDeferredValue: any;
declare const React: typeof import('react'); export default React;
`;

/** Shared by all projects, so it only holds TypeScript's own library files and the stub, never a file of a project. */
const parsedLibraryFiles = new Map();
const caseInsensitive = !ts.sys.useCaseSensitiveFileNames;
const keyOf = (absolute) => (caseInsensitive ? toPosix(absolute).toLowerCase() : toPosix(absolute));
const libraryDirectory = toPosix(path.dirname(ts.getDefaultLibFilePath(COMPILER_OPTIONS)));

function isLibraryFile(fileName) {
  const absolute = path.resolve(fileName);
  return keyOf(path.dirname(absolute)) === keyOf(libraryDirectory) && /^lib(\.[\w-]+)*\.d\.ts$/i.test(path.basename(absolute));
}

/**
 * Says what the compiler may look at: the project without its secrets, and TypeScript's library. An import, a tsconfig
 * path or a reference directive can name any path of this disk, such as the files of another account.
 */
function accessOf(root) {
  const answers = new Map();
  return (name) => {
    const absolute = path.resolve(name);
    const key = keyOf(absolute);
    if (!answers.has(key)) {
      const isShared = key === keyOf(libraryDirectory) || isLibraryFile(absolute);
      const isOwn = key === keyOf(path.resolve(root)) || (resolveInside(root, absolute) !== null && !isSecretPath(absolute));
      answers.set(key, isShared || isOwn);
    }
    return answers.get(key);
  };
}

export function createTsProject(
  root,
  allFiles,
  overlay = new Map(),
  previous
) {
  const rootPosix = toPosix(path.resolve(root)).replace(/\/$/, '');
  const absoluteOf = (relative) => `${rootPosix}/${relative}`;
  const relativeOfKey = new Map();
  const known = new Set(allFiles);
  for (const [relative, text] of overlay) {
    if (text === null) known.delete(relative);
    else known.add(relative);
  }
  for (const relative of known) if (isSecretFile(relative)) known.delete(relative);
  const mayRead = accessOf(root);
  const readDisk = (fileName) => (mayRead(fileName) ? ts.sys.readFile(fileName) : undefined);
  const realRootPosix = toPosix(ts.sys.realpath(rootPosix)).replace(/\/$/, '');
  const files = Array.from(known).filter((file) => TS_EXTENSIONS.test(file)).sort();
  for (const relative of known) relativeOfKey.set(keyOf(absoluteOf(relative)), relative);

  const overlayText = (absolute) => {
    if (overlay.size === 0) return undefined;
    const relative = path.posix.relative(rootPosix, toPosix(absolute));
    return overlay.has(relative) ? overlay.get(relative) : undefined;
  };

  const stubPath = `${rootPosix}/__devmind_stubs__/react.d.ts`;
  const sourceFiles = new Map();

  const host = {
    getSourceFile(fileName, languageVersionOrOptions) {
      const key = keyOf(fileName);
      if (sourceFiles.has(key)) return sourceFiles.get(key);
      let result;
      const relative = relativeOfKey.get(key);
      if (key === keyOf(stubPath)) {
        result = cachedLibraryFile(fileName, languageVersionOrOptions, () => REACT_STUB);
      } else if (relative === undefined && isLibraryFile(fileName)) {
        result = cachedLibraryFile(fileName, languageVersionOrOptions, () => readDisk(fileName));
      } else {
        const raw = relative === undefined ? readDisk(fileName) : (overlayText(fileName) ?? readDisk(fileName));
        if (raw !== undefined && raw !== null) {
          const text = relative === undefined ? raw : normalizeNewlines(raw);
          // Reusing unchanged SourceFile objects is what makes rebuilding after an edit incremental.
          const old = relative === undefined ? undefined : previous?.sourceFile(relative);
          result = old && old.text === text ? old : ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
        }
      }
      sourceFiles.set(key, result);
      return result;
    },
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    writeFile: () => undefined,
    getCurrentDirectory: () => rootPosix,
    getCanonicalFileName: (fileName) => (caseInsensitive ? fileName.toLowerCase() : fileName),
    useCaseSensitiveFileNames: () => !caseInsensitive,
    getNewLine: () => '\n',
    fileExists(fileName) {
      const text = overlayText(fileName);
      if (text !== undefined) return text !== null;
      return keyOf(fileName) === keyOf(stubPath) || (mayRead(fileName) && ts.sys.fileExists(fileName));
    },
    readFile(fileName) {
      const text = overlayText(fileName);
      if (text !== undefined) return text ?? undefined;
      return readDisk(fileName);
    },
    directoryExists: (directory) => mayRead(directory) && ts.sys.directoryExists(directory),
    getDirectories: (directory) =>
      mayRead(directory) ? ts.sys.getDirectories(directory).filter((name) => mayRead(path.join(directory, name))) : [],
    realpath(fileName) {
      if (!mayRead(fileName)) return fileName;
      const real = toPosix(ts.sys.realpath(fileName));
      // The project may be reached through a link; its files keep the names under which they are known.
      return real.startsWith(`${realRootPosix}/`) ? rootPosix + real.slice(realRootPosix.length) : real;
    },
  };

  const aliases = new AliasResolver(rootPosix, Array.from(known), host);
  const cache = ts.createModuleResolutionCache(rootPosix, host.getCanonicalFileName, COMPILER_OPTIONS);

  const resolveModule = (specifier, containingFile) => {
    const direct = ts.resolveModuleName(specifier, containingFile, COMPILER_OPTIONS, host, cache).resolvedModule;
    // An installed but untyped React is as opaque as a missing one.
    if (direct && !(specifier === 'react' && /\.[cm]?js$/.test(direct.resolvedFileName))) return direct;
    for (const candidate of aliases.candidates(specifier, containingFile)) {
      const mapped = ts.resolveModuleName(candidate, containingFile, COMPILER_OPTIONS, host, cache).resolvedModule;
      if (mapped) return { ...mapped, isExternalLibraryImport: false };
    }
    if (specifier === 'react') return { resolvedFileName: stubPath, extension: ts.Extension.Dts, isExternalLibraryImport: true };
    return direct;
  };

  host.resolveModuleNameLiterals = (literals, containingFile) =>
    literals.map((literal) => ({ resolvedModule: resolveModule(literal.text, containingFile) }));

  const program = ts.createProgram({
    rootNames: files.map(absoluteOf),
    options: COMPILER_OPTIONS,
    host,
    oldProgram: previous?.program,
  });

  return {
    root,
    program,
    checker: program.getTypeChecker(),
    files,
    sourceFile: (relative) => program.getSourceFile(absoluteOf(relative)),
    relativePath: (sourceFile) => relativeOfKey.get(keyOf(sourceFile.fileName)),
    resolveImport(fromRelative, specifier) {
      const resolved = resolveModule(specifier, absoluteOf(fromRelative));
      return resolved ? relativeOfKey.get(keyOf(resolved.resolvedFileName)) : undefined;
    },
    resolveAsset(fromRelative, specifier) {
      const from = absoluteOf(fromRelative);
      const wanted = specifier.replace(/\?.*$/, '');
      const candidates = wanted.startsWith('.') ? [path.posix.join(path.posix.dirname(from), wanted)] : aliases.candidates(wanted, from);
      return candidates.map((candidate) => relativeOfKey.get(keyOf(candidate))).find(Boolean);
    },
    isBrokenInternalImport(fromRelative, specifier) {
      if (!specifier.startsWith('.') && aliases.candidates(specifier, absoluteOf(fromRelative)).length === 0) return false;
      if (resolveModule(specifier, absoluteOf(fromRelative))) return false;
      // Stylesheets, images and other assets exist but are not modules.
      const asset = specifier.startsWith('.') && path.resolve(path.dirname(absoluteOf(fromRelative)), specifier.replace(/\?.*$/, ''));
      return !(asset && resolveInside(root, asset) && fs.existsSync(asset) && fs.statSync(asset).isFile());
    },
    /** For texts of the compiler that are shown: they name files by their full path on this server. */
    withoutServerPaths(text) {
      let result = text;
      for (const folder of new Set([rootPosix, realRootPosix])) result = result.split(`${folder}/`).join('').split(folder).join('.');
      return result.split(`${libraryDirectory}/`).join('typescript/');
    },
  };
}

function cachedLibraryFile(
  fileName,
  options,
  read
) {
  const key = keyOf(fileName);
  if (!parsedLibraryFiles.has(key)) {
    const text = read();
    parsedLibraryFiles.set(key, text === undefined ? undefined : ts.createSourceFile(fileName, text, options, true));
  }
  return parsedLibraryFiles.get(key);
}

/** tsconfig/jsconfig `paths`, workspace package names and the common `@/` -> `src/` bundler alias. */
class AliasResolver {
  configs = [];
  packages = [];
  packageDirectories = [];

  constructor(rootPosix, files, host) {
    for (const file of files) {
      const base = path.posix.basename(file);
      const absolute = `${rootPosix}/${file}`;
      const directory = path.posix.dirname(absolute);
      if (/^(ts|js)config(\.[\w-]+)?\.json$/.test(base)) {
        const options = ts.readConfigFile(absolute, host.readFile).config?.compilerOptions;
        if (options?.paths && typeof options.paths === 'object') {
          this.configs.push({
            directory,
            base: path.posix.join(directory, options.baseUrl || '.'),
            paths: Object.entries(options.paths).filter((entry) => Array.isArray(entry[1])),
          });
        }
      } else if (base === 'package.json') {
        this.packageDirectories.push(directory);
        try {
          const manifest = JSON.parse(host.readFile(absolute) || '{}');
          if (typeof manifest.name === 'string') {
            this.packages.push({ name: manifest.name, directory, main: manifest.source || manifest.module || manifest.main });
          }
        } catch {
          // A malformed manifest only means the package cannot be imported by name.
        }
      }
    }
    const deepestFirst = (a, b) => b.length - a.length;
    this.configs.sort((a, b) => deepestFirst(a.directory, b.directory));
    this.packageDirectories.sort(deepestFirst);
  }

  candidates(specifier, containingFile) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) return [];
    const from = toPosix(containingFile);
    const results = [];
    // path.posix.resolve() would treat `C:/...` as relative.
    const join = (base, relative) => (/^(\/|[A-Za-z]:\/)/.test(relative) ? relative : path.posix.join(base, relative));
    for (const config of this.configs) {
      if (!from.startsWith(`${config.directory}/`)) continue;
      for (const [pattern, targets] of config.paths) {
        const [prefix, suffix = ''] = pattern.split('*');
        const matches = pattern.includes('*')
          ? specifier.startsWith(prefix) && specifier.endsWith(suffix)
          : specifier === pattern;
        if (!matches) continue;
        const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const target of targets) results.push(join(config.base, target.replace('*', middle)));
      }
    }
    for (const pkg of this.packages) {
      if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;
      const rest = specifier.slice(pkg.name.length + 1);
      if (rest) results.push(`${pkg.directory}/${rest}`, `${pkg.directory}/src/${rest}`);
      else {
        results.push(`${pkg.directory}/src/index`, `${pkg.directory}/index`);
        if (pkg.main) results.push(join(pkg.directory, pkg.main));
      }
    }
    const conventional = specifier.match(/^[@~]\/(.+)$/);
    const owner = conventional && this.packageDirectories.find((directory) => from.startsWith(`${directory}/`));
    if (conventional && owner) results.push(`${owner}/src/${conventional[1]}`, `${owner}/${conventional[1]}`);
    return results;
  }
}
