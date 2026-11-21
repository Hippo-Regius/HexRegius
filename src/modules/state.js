// Etat global de l'interface et constantes de l'editeur hex.

export const BYTES_PER_ROW = 16;
export const HEX_ROW_HEIGHT = 24;

export const state = {
  file1Path: null,
  file2Path: null,
  file1Name: '',
  file2Name: '',
  isSingleMode: false,

  baseBytes: new Uint8Array(0),
  activeBytes: new Uint8Array(0),
  originalActiveBytes: new Uint8Array(0),
  // Nombre d'octets differents de originalActiveBytes (maintenu par writeByte).
  // Les octets modifies / differents ne sont plus stockes dans des Set : on
  // compare directement les buffers (aucune memoire en plus, meme si tout differe).
  editedCount: 0,
  // Debut de la selection hex (null = pas de selection). Fin = cursorOffset.
  selAnchor: null,
  undoStack: [],
  redoStack: [],

  blocks: [],
  maps: [],
  bookmarks: [],
  selectedBlockIdx: -1,
  selectedMapIdx: -1,

  cursorOffset: 0,
  cursorPane: 'hex',
  nibbleBuffer: '',
  findMatches: [],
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

  // Auparavant creees au fil de l'eau dans le code : declarees ici pour que
  // tout l'etat de l'interface soit visible au meme endroit.
  offsetRadix: 'hex', // base d'affichage des offsets dans l'editeur hex : 'hex' ou 'dec'
  analyzing: false, // analyse en cours (boutons de chargement desactives)
  copySource: 'f2', // fichier copie par Ctrl+C en mode comparaison ('f1' ou 'f2')
  bookmarkKeys: null, // cles de stockage des signets du fichier charge
  has3d: false, // une surface 3D a deja ete construite
  userPicked3DZMode: false, // l'utilisateur a choisi lui-meme le mode Z de la 3D
  view3dFitKey: null, // dimensions de la derniere surface cadree par la camera
  refresh3dTimer: null, // rafraichissement 3D differe apres une edition
  zScaleTimer: null, // rafraichissement 3D differe pendant le reglage de hauteur
};
