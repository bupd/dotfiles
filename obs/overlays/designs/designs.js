// One entry per design direction. Rectangles are real 1920x1080 scene coordinates: [x, y, w, h, radius].
window.DESIGNS = [
  { id: 'phosphor',  line: 'Green phosphor terminal with drifting hex dumps, close to the current chat look.',
    screen: [40, 56, 1840, 984, 14],   cam: [1432, 782, 416, 234, 14], chat: [1352, 84, 500, 320] },
  { id: 'blueprint', line: 'Cobalt drafting sheet where packets travel a service diagram and frames carry dimension lines.',
    screen: [48, 124, 1480, 832, 10],  cam: [1568, 728, 304, 228, 10], chat: [1568, 124, 304, 540] },
  { id: 'greenbar',  line: 'Fanfold listing paper feeding upward, ink borders and a hard shadow. The only light one.',
    screen: [84, 60, 1408, 792, 12],   cam: [1532, 624, 304, 228, 12], chat: [1532, 60, 304, 516] },
  { id: 'automata',  line: 'Game of Life in chunky pixels, stepped corners and marching ants.',
    screen: [40, 40, 1536, 864, 16],   cam: [1616, 640, 264, 264, 16], chat: [1616, 40, 264, 560] },
  { id: 'branch',    line: 'Soft dark gradient with a git graph flowing down and a slow colour ring.',
    screen: [110, 62, 1700, 956, 22],  cam: [1548, 790, 340, 255, 22], chat: [1508, 26, 390, 300] },
];
