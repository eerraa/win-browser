#define wmain consentMain
#include "../../native/consent.cpp"
#undef wmain
#include <cassert>

int wmain() {
  const DWORD pid = GetCurrentProcessId();
  const std::wstring name = L"WB-placement-" + std::to_wstring(pid);
  HDESK desktop = CreateDesktopW(name.c_str(), nullptr, nullptr, 0, GENERIC_ALL, nullptr);
  assert(desktop && SetThreadDesktop(desktop));
  HWND front = CreateWindowW(L"STATIC", L"work", WS_OVERLAPPEDWINDOW, 0, 0, 300, 300, nullptr, nullptr, nullptr, nullptr);
  HWND browser = CreateWindowW(L"STATIC", L"browser", WS_OVERLAPPEDWINDOW, 0, 0, 300, 300, nullptr, nullptr, nullptr, nullptr);
  HWND child = CreateWindowW(L"STATIC", L"child", WS_CHILD, 0, 0, 30, 30, browser, nullptr, nullptr, nullptr);
  assert(front && browser && child);
  ShowWindow(front, SW_SHOWNORMAL);
  assert(SetWindowPos(front, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW));
  SetActiveWindow(front);
  assert(IsWindowVisible(front) && GetActiveWindow() == front);
  assert(!placeBehind(browser, pid + 1) && !placeBehind(child, pid));
  assert(placeBehind(browser, pid) && !IsWindowVisible(browser));
  ShowWindow(browser, SW_SHOWNOACTIVATE);
  assert(IsWindowVisible(browser));
  assert(GetActiveWindow() == front);
  HWND below = front;
  while (below && below != browser) below = GetWindow(below, GW_HWNDNEXT);
  assert(below == browser);
  WINDOWPLACEMENT before{sizeof(WINDOWPLACEMENT)};
  assert(GetWindowPlacement(browser, &before));
  ShowWindow(browser, SW_SHOWMINNOACTIVE);
  assert(IsWindowVisible(browser) && IsIconic(browser));
  const HRGN shape = CreateRectRgn(5, 5, 250, 250);
  assert(shape && SetWindowRgn(browser, shape, TRUE));
  assert(placeBehind(browser, pid));
  assert(!IsIconic(browser) && GetActiveWindow() == front);
  WINDOWPLACEMENT after{sizeof(WINDOWPLACEMENT)};
  assert(GetWindowPlacement(browser, &after));
  assert(EqualRect(&before.rcNormalPosition, &after.rcNormalPosition));
  below = front;
  while (below && below != browser) below = GetWindow(below, GW_HWNDNEXT);
  RECT region{};
  assert(below == browser && GetWindowRgnBox(browser, &region) == SIMPLEREGION);
  assert(region.left == 5 && region.top == 5 && region.right == 250 && region.bottom == 250);
  SetActiveWindow(browser);
  assert(!placeBehind(browser, pid) && GetActiveWindow() == browser);
  DestroyWindow(browser);
  DestroyWindow(front);
  return 0;
}
