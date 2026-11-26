// Global UI state and hex editor constants.

export const BYTES_PER_ROW = 16;
export const HEX_ROW_HEIGHT = 24;

export const state = {
  file1Path: null,
  file2Path: null,
  file1Name: '',
  file2Name: '',
  // Where the edited buffer was last saved (null = never saved since loading).
  // From then on, originalActiveBytes is the content of that file.
  savedPath: null,
  // Incremented each time new files replace the loaded ones: an async result
  // (save...) that ends after another load must not touch the new session.
  loadId: 0,
  isSingleMode: false,

  baseBytes: new Uint8Array(0),
  activeBytes: new Uint8Array(0),
  originalActiveBytes: new Uint8Array(0),
  // Number of bytes that differ from originalActiveBytes (kept up to date by writeByte).
  // Modified / differing bytes are no longer stored in Sets: the buffers are
  // compared directly (no extra memory, even if everything differs).
  editedCount: 0,
  // Start of the hex selection (null = no selection). End = cursorOffset.
  selAnchor: null,
  // Rectangle of map table cells inside that selection (see isOffsetSelected);
  // ignored as soon as the anchor or the cursor moves.
  selRect: null,
  undoStack: [],
  redoStack: [],

  blocks: [], // first difference blocks (see setBlocks in files.js)
  blocksTotal: 0, // exact number of difference blocks
  diffBins: [], // density of all the differences (minimap), 0-255 per bin
  maps: [],
  bookmarks: [],
  selectedBlockIdx: -1,
  selectedMapIdx: -1,

  cursorOffset: 0,
  cursorPane: 'hex',
  nibbleBuffer: '',
  // Search results: number of matches, offset and index of the current one
  // (positions are not stored: see runFind in hex-tools.js).
  findCount: 0,
  findAt: -1,
  findMatchIdx: -1,

  view2d: {
    startOffset: 0,
    width: '16-bit',
    endian: 'LoHi',
    curve: 'both',
    autoScale: true,
    yMin: 0,
    yMax: 65535,
    zoomPct: 100,
    hoverOffset: null,
    lastPtsCount: 0,
  },

  view3d: {
    offset: 0,
    length: 256,
    cols: 16,
    rows: 16,
    label: '',
  },

  // Previously created on the fly throughout the code: declared here so that
  // the whole UI state is visible in one place.
  offsetRadix: 'hex', // offset display base in the hex editor: 'hex' or 'dec'
  analyzing: false, // analysis in progress (load buttons disabled)
  copySource: 'f2', // file copied by Ctrl+C in compare mode ('f1' or 'f2')
  bookmarkKeys: null, // storage keys of the loaded file's bookmarks
  has3d: false, // a 3D surface has already been built
  userPicked3DZMode: false, // the user picked the 3D Z mode themselves
  view3dFitKey: null, // dimensions of the last surface framed by the camera
  refresh3dTimer: null, // delayed 3D refresh after an edit
  zScaleTimer: null, // delayed 3D refresh while adjusting the height
};
