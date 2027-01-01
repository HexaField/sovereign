// JSON Schemas for the local-llm backend's built-in tool set, in OpenAI
// function-calling format. `ToolSchema` is the shape @sovereign/summary's
// inference client already sends over the wire (`{ type: 'function',
// function: { name, description, parameters } }`) — reused here so both
// consumers of the OpenAI-compatible chat-completions endpoint agree on one
// definition instead of drifting apart.
//
// Field names deliberately mirror Claude Code's own Read/Write/Edit/Bash/
// Grep/Glob/LS tools (including Grep's `-i`/`-n`/`-A`/`-B`/`-C` flags) —
// local models fine-tuned on Claude Code tool-call traces already know this
// shape, which measurably improves tool-call reliability over a bespoke one.

import type { ToolSchema } from '../inference.js'

export type { ToolSchema }

const readSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Read',
    description:
      'Reads a text file. Returns the lines with line numbers (like `cat -n`). ' +
      'Lines longer than 2000 characters are cut. Use offset and limit to page through a large file. ' +
      'Refuses binary files. Refuses files over 256 KB unless you give offset or limit.',
    parameters: {
      type: 'object',
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file to read.' },
        offset: { type: 'integer', minimum: 0, description: 'Line number to start reading from (0-indexed).' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to read. Defaults to 2000.' }
      },
      additionalProperties: false
    }
  }
}

const writeSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Write',
    description:
      'Writes content to a file, creating parent directories as needed. Overwrites the file if it already exists. ' +
      'Refuses to overwrite a file that has not been Read in this session — Read it first.',
    parameters: {
      type: 'object',
      required: ['file_path', 'content'],
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file to write.' },
        content: { type: 'string', description: 'Full content to write to the file.' }
      },
      additionalProperties: false
    }
  }
}

const editSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Edit',
    description:
      'Replaces text in a file. Read the file first. `old_string` must match one place in the file, ' +
      'unless `replace_all` is true. If the exact text is not found, the tool also accepts straight quotes and ' +
      'hyphens for curly quotes and dashes, and ignores trailing whitespace at line ends. Indentation must match. ' +
      'On a miss, the error shows the closest lines of the file. On success, the result shows the changed lines. ' +
      'Use `edits` for several changes to one file: each matches the original file, and all apply or none do.',
    parameters: {
      type: 'object',
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'Absolute path to the file to edit.' },
        old_string: {
          type: 'string',
          description: 'Text to find. Must be unique in the file unless replace_all is set.'
        },
        new_string: { type: 'string', description: 'Text to replace old_string with. Must differ from old_string.' },
        replace_all: {
          type: 'boolean',
          description:
            'Replace every occurrence of old_string instead of requiring exactly one match. Defaults to false.'
        },
        edits: {
          type: 'array',
          description: 'Several replacements in this file, instead of old_string and new_string.',
          items: {
            type: 'object',
            required: ['old_string', 'new_string'],
            properties: {
              old_string: { type: 'string', description: 'Text to find. Must be unique in the original file.' },
              new_string: { type: 'string', description: 'Text to replace it with.' }
            },
            additionalProperties: false
          }
        }
      },
      additionalProperties: false
    }
  }
}

const bashSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Bash',
    description:
      'Runs a shell command and returns its stdout and stderr. The working directory must be in an allowed ' +
      'directory. The command itself is not sandboxed: it runs with your user permissions. ' +
      'A timeout or a stop kills the command and every process it started. ' +
      'Output over 10,000 characters is cut to its start and end, and the full output is saved to a file ' +
      'that you can read with Grep or Read.',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        cwd: {
          type: 'string',
          description: 'Working directory for the command. Defaults to the session working directory.'
        },
        timeout: {
          type: 'integer',
          minimum: 1,
          description: 'Maximum time to allow the command to run, in milliseconds.'
        }
      },
      additionalProperties: false
    }
  }
}

const grepSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Grep',
    description:
      'Searches file contents using ripgrep. Supports regular expressions plus path/glob/type filters, and three ' +
      'output modes: "files_with_matches" (default), "content", or "count".',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern to search for.' },
        path: {
          type: 'string',
          description: 'File or directory to search in. Defaults to the session working directory.'
        },
        glob: { type: 'string', description: 'Glob filter for files to include, e.g. "*.ts".' },
        type: { type: 'string', description: 'Restrict the search to a ripgrep file type, e.g. "js", "py", "rust".' },
        output_mode: {
          type: 'string',
          enum: ['content', 'files_with_matches', 'count'],
          description: 'What to return. Defaults to "files_with_matches".'
        },
        '-i': { type: 'boolean', description: 'Case-insensitive search.' },
        '-n': { type: 'boolean', description: 'Show line numbers in output (content mode only). Defaults to true.' },
        '-A': {
          type: 'integer',
          minimum: 0,
          description: 'Lines of context to show after each match (content mode only).'
        },
        '-B': {
          type: 'integer',
          minimum: 0,
          description: 'Lines of context to show before each match (content mode only).'
        },
        '-C': {
          type: 'integer',
          minimum: 0,
          description: 'Lines of context to show before and after each match (content mode only).'
        },
        multiline: { type: 'boolean', description: 'Allow patterns to span multiple lines. Defaults to false.' },
        head_limit: { type: 'integer', minimum: 1, description: 'Cap the number of results returned. Defaults to 250.' }
      },
      additionalProperties: false
    }
  }
}

const globSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'Glob',
    description:
      'Finds files matching a glob pattern (e.g. "**/*.ts", "src/**/*.test.js"). Skips files that .gitignore ' +
      'ignores. Results are sorted by modification time, most recently modified first.',
    parameters: {
      type: 'object',
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match against file paths relative to `path`.' },
        path: { type: 'string', description: 'Directory to search within. Defaults to the session working directory.' }
      },
      additionalProperties: false
    }
  }
}

const lsSchema: ToolSchema = {
  type: 'function',
  function: {
    name: 'LS',
    description: 'Lists the contents of a directory, showing entry type, size, and modification time for each item.',
    parameters: {
      type: 'object',
      required: [],
      properties: {
        path: {
          type: 'string',
          description: 'Absolute path to the directory to list. Defaults to the session working directory.'
        },
        ignore: { type: 'array', items: { type: 'string' }, description: 'Glob patterns to exclude from the listing.' }
      },
      additionalProperties: false
    }
  }
}

/** The 7 core filesystem/shell tool schemas. */
export const CORE_TOOL_SCHEMAS: ToolSchema[] = [
  readSchema,
  writeSchema,
  editSchema,
  bashSchema,
  grepSchema,
  globSchema,
  lsSchema
]

/** @deprecated Use CORE_TOOL_SCHEMAS — this alias kept for back-compat. */
export const TOOL_SCHEMAS: ToolSchema[] = CORE_TOOL_SCHEMAS
