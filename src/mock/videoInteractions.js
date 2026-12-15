// src/mock/videoInteractions.js
// Mock video interactions for user "userid1" with random video ids 1-3

const videoInteractions = [
  {
    userId: "userid1",
    videoId: "1",
    liked: true,
    disliked: false,
    saved: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "2",
    liked: false,
    disliked: false,
    saved: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "3",
    liked: false,
    disliked: true,
    saved: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    userId: "userid1",
    videoId: "1",
    liked: true,
    disliked: false,
    saved: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];

export default videoInteractions;
