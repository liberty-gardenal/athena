import { describe, expect, it } from 'vitest'

import { folderProjectName } from './quickStartProject'

describe('folderProjectName', () => {
  it('takes the last folder of a Windows, POSIX or WSL path', () => {
    expect(folderProjectName('C:\\Users\\ana\\projetos\\loja')).toBe('loja')
    expect(folderProjectName('/Users/ana/projetos/site-novo/')).toBe('site-novo')
    expect(folderProjectName('\\\\wsl.localhost\\Ubuntu\\home\\ana\\api')).toBe('api')
  })

  it('falls back to a plain name for a drive root or an empty path', () => {
    expect(folderProjectName('C:\\')).toBe('Project')
    expect(folderProjectName('')).toBe('Project')
  })
})
