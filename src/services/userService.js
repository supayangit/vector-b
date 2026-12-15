// User Service
// - getUserById

import mockUsers from '../mock/users.js';

export const getUserById = async (id) => {
  const user = mockUsers.find((u) => u.id === id);
  return user;
};

export default { getUserById };
