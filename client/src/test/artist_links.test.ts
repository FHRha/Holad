import { describe, it, expect } from 'vitest';
import { splitArtists } from '../components/common/ArtistLinks';

describe('splitArtists', () => {
  it('keeps compound names with unspaced slashes intact', () => {
    expect(splitArtists('AC/DC')).toEqual(['AC/DC']);
    expect(splitArtists('AC/DC & Metallica')).toEqual(['AC/DC', 'Metallica']);
  });

  it('splits artists separated by spaced slash', () => {
    expect(splitArtists('Artist A / Artist B')).toEqual(['Artist A', 'Artist B']);
  });

  it('splits artists separated by feat., ft., and featuring', () => {
    expect(splitArtists('Artist A feat. Artist B')).toEqual(['Artist A', 'Artist B']);
    expect(splitArtists('Artist A ft. Artist B')).toEqual(['Artist A', 'Artist B']);
    expect(splitArtists('Artist A featuring Artist B')).toEqual(['Artist A', 'Artist B']);
  });

  it('splits artists separated by spaced x without breaking names containing x', () => {
    expect(splitArtists('Artist A x Artist B')).toEqual(['Artist A', 'Artist B']);
    expect(splitArtists('Lil Nas X')).toEqual(['Lil Nas X']);
    expect(splitArtists('X Ambassadors')).toEqual(['X Ambassadors']);
  });

  it('splits artists separated by comma, semicolon, bullet, and ampersand without empty fragments', () => {
    expect(splitArtists('Artist A, Artist B')).toEqual(['Artist A', 'Artist B']);
    expect(splitArtists('Artist A; Artist B • Artist C & Artist D')).toEqual([
      'Artist A',
      'Artist B',
      'Artist C',
      'Artist D',
    ]);
    expect(splitArtists(' , Artist A ; , Artist B & ')).toEqual(['Artist A', 'Artist B']);
    expect(splitArtists('   ')).toEqual([]);
  });
});
