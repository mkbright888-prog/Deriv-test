import React, { useEffect, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';

interface PythonModuleFile {
  path: string;
  phase: string;
  description: string;
  content: string;
}

export const PythonExportView: React.FC = () => {
  const [files, setFiles] = useState<PythonModuleFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('digits_and_options_math.py');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    fetch('/api/python/files')
      .then((r) => r.json())
      .then((data) => {
        const list = (data.files ?? []) as PythonModuleFile[];
        setFiles(list);
        if (list.length > 0 && !list.some((f) => f.path === selectedPath)) {
          setSelectedPath(list[0].path);
        }
      })
      .catch(() => {});
  }, []);

  const activeFile = files.find((f) => f.path === selectedPath) ?? files[0];

  const handleCopy = async () => {
    if (!activeFile) return;
    await navigator.clipboard.writeText(activeFile.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-slate-800/90 bg-[#0F1523] p-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Python 3.11+ Standalone Syndicate Export (Phase 1 & Upgrade Phases A–C)
          </h2>
          <p className="text-xs text-slate-400">
            Complete production-ready asyncio modules for Groq, Gemini, Nvidia NIM, Deriv WebSocket, pip-exact Digits/Options math, SQLite memory, and the 40-agent War Room.
          </p>
        </div>

        <a
          href="/api/python/download"
          download="deriv-40-agent-syndicate-python.zip"
          className="inline-flex items-center gap-2 rounded bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 whitespace-nowrap"
        >
          <Download className="h-4 w-4" />
          Download Full Python ZIP
        </a>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <aside className="lg:col-span-4 rounded border border-slate-800/90 bg-[#0F1523] p-2">
          <div className="space-y-1">
            {files.map((f) => {
              const active = f.path === activeFile?.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => setSelectedPath(f.path)}
                  className={`w-full rounded px-3 py-2.5 text-left transition-colors ${
                    active
                      ? 'bg-slate-800 text-amber-400'
                      : 'text-slate-300 hover:bg-slate-800/40'
                  }`}
                >
                  <div className="font-mono text-xs font-semibold">{f.path}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{f.phase}</div>
                </button>
              );
            })}
          </div>
        </aside>

        <section className="lg:col-span-8 flex flex-col rounded border border-slate-800/90 bg-[#0F1523]">
          {activeFile ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
                <div>
                  <div className="font-mono text-xs font-semibold text-slate-100">
                    {activeFile.path}
                  </div>
                  <div className="text-[11px] text-slate-400">{activeFile.description}</div>
                </div>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy Module'}
                </button>
              </div>
              <pre className="max-h-[640px] overflow-auto bg-[#0A0E17] p-4 font-mono text-xs leading-relaxed text-slate-200">
                <code>{activeFile.content}</code>
              </pre>
            </>
          ) : (
            <div className="p-8 text-center text-xs text-slate-500">Loading Python modules...</div>
          )}
        </section>
      </div>
    </div>
  );
};
